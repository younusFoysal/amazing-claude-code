import { createHash, randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import type { RemoteDevice, WebviewMessage } from '../../../webview/src/protocol'
import type { Feature, HubAccess } from '../feature'
import type { Json } from '../platform'
import type { Tab } from '../tab'
import { admit, ArrivedMessages, RemoteLimits } from './commands'
import {
  agentProof, agree, decodeKeys, decodePublic, derive, deviceProof, encodeKeys, encodePublic, fingerprint, generateKeys, MAX_ATTEMPTS, newSecret, OFFER_LIFETIME_MS, offerUrl, resume, sameBytes,
  type Keys, type SessionKeys,
} from './crypto'
import { catchUp, FACTS, FEED, fitted, forPhone, OVERVIEW, slotOf } from './feed'
import { RelayLink } from './link'
import { RemoteOutbox } from './outbox'
import { mayArriveInParts, RemoteParts } from './parts'
import { limitOf, pushTitle, reasonOfError, type Reason } from './push'
import { DeviceSessions } from './sessions'
import { ADDRESS_BYTES, buildFrame, CONTROL, decodeAddress, encodeAddress, PUSH, SEALED, type Envelope } from './wire'

export const DEFAULT_RELAY = 'wss://relay.mzpizote.com'
/** A phone heard within this is in somebody's hand, and needs no push. */
const AWAKE_MS = 45_000
const INVENTORY_MS = 200
const STALE_EVERY_MS = 5000
const HEADSTONES = 32
const FACTS_REMEMBERED = 512

interface Saved { enabled: boolean; agentId: string; devices: RemoteDevice[]; revoked: string[] }
interface Offer { secret: Buffer; expiresAt: number; attempts: number; used: boolean; url: string; timer: NodeJS.Timeout }
interface Asking { deviceId: string; label: string; fingerprint: string; keys: SessionKeys; agentPub: string; proof: Buffer }
interface Snapshot { status: string; since: number; workSince: number; worked: boolean; agents: Set<string> }

/**
 * Phone access: RemoteAgent.kt over the same wire, for the same phone app and the same relay.
 *
 * Every window is an agent of its own, under an id kept with its workspace. The plugin gathers all its projects
 * under one id because one process has them all; here each window is a process apart, two of them under one id
 * would throw each other off the relay, and VS Code never has one workspace open twice.
 */
export class RemoteAgent implements Feature {
  readonly name = 'remote'
  private saved: Saved
  private keys: Keys | undefined
  private keysKept = true
  private readonly secrets = new Map<string, Buffer>()
  private loading: Promise<void> | undefined
  private link: RelayLink | undefined
  private offer: Offer | undefined
  private asking: Asking | undefined

  private readonly outbox = new RemoteOutbox()
  private readonly sessions = new DeviceSessions()
  private readonly limits = new RemoteLimits()
  private readonly parts = new RemoteParts()
  private readonly arrived = new ArrivedMessages()
  /** The conversation each device has open; empty for its list. */
  private readonly watching = new Map<string, string>()
  private readonly lastHeard = new Map<string, number>()
  private readonly handshakes = new Map<string, { devicePub: string; agentPub: string }>()
  private readonly staleAt = new Map<string, number>()
  private readonly sentFacts = new Map<string, Map<string, string>>()

  private readonly snapshots = new Map<string, Snapshot>()
  private readonly pending = new Set<string>()
  private readonly pushed = new Map<string, number>()
  private mode = ''
  /** The panel's page is being handed what it missed: its own business, and all of it known here. */
  private joining = false
  private restoring = ''
  private inventoryTimer: NodeJS.Timeout | undefined

  constructor(private readonly hub: HubAccess) {
    const saved = hub.at.getState<Partial<Saved>>('workspace', 'remote') ?? {}
    this.saved = { enabled: saved.enabled === true, agentId: saved.agentId ?? '', devices: saved.devices ?? [], revoked: saved.revoked ?? [] }
    if (this.saved.enabled) void this.start()
  }

  // --- The person at the desk -------------------------------------------------

  handle(message: WebviewMessage): boolean {
    switch (message.type) {
      case 'setRemoteEnabled': this.enable(message.enabled); return true
      case 'setRelayUrl': this.setRelay(message.url); return true
      case 'startPairing': void this.startPairing().catch((error) => this.log(`pairing: ${(error as Error).message}`)); return true
      case 'cancelPairing': case 'refusePairing': this.endPairing(); this.announce(); return true
      case 'approvePairing': void this.approve().catch((error) => this.log(`pairing: ${(error as Error).message}`)); return true
      case 'revokeDevice': this.revoke(message.deviceId); return true
      case 'revokeAllDevices': for (const { id } of [...this.saved.devices]) this.revoke(id); return true
    }
    return false
  }

  private relay(): string {
    return this.hub.at.getState<string>('global', 'remoteRelay') || DEFAULT_RELAY
  }

  private setRelay(url: string): void {
    this.hub.at.setState('global', 'remoteRelay', url.trim())
    // The code on the screen leads to the old relay.
    this.endPairing()
    if (this.saved.enabled) { this.stop(); void this.start() }
    this.announce()
  }

  private enable(on: boolean): void {
    this.saved.enabled = on
    this.save()
    if (on) void this.start()
    else this.stop()
    this.announce()
  }

  private save(): void {
    this.hub.at.setState('workspace', 'remote', { ...this.saved })
  }

  private log(text: string): void {
    this.hub.at.log(`remote: ${text}`)
  }

  /** The keychain is asked only once the feature is wanted: it may well ask the person in turn. */
  private load(): Promise<void> {
    return (this.loading ??= this.loadKeys().catch((error) => { this.loading = undefined; throw error }))
  }

  private async loadKeys(): Promise<void> {
    const { secrets } = this.hub.at
    if (!this.saved.agentId) {
      this.saved.agentId = encodeAddress(randomBytes(ADDRESS_BYTES))
      this.save()
    }
    const name = `remote.agent.${this.saved.agentId}`
    const kept = await secrets.get(name)
    this.keys = kept ? decodeKeys(kept) : undefined
    if (!this.keys) {
      this.keys = generateKeys()
      const text = encodeKeys(this.keys)
      this.keysKept = await secrets.set(name, text).then(async () => (await secrets.get(name)) === text).catch(() => false)
    }
    for (const { id } of this.saved.devices) {
      const secret = await secrets.get(this.secretName(id))
      if (secret) this.secrets.set(id, Buffer.from(secret, 'base64'))
    }
  }

  private secretName(deviceId: string): string {
    return `remote.device.${this.saved.agentId}.${deviceId}`
  }

  private async start(): Promise<void> {
    try { await this.load() } catch (error) { return this.log(`the keys were not read: ${(error as Error).message}`) }
    // Turned off again while the keychain was thinking, or turned on twice.
    if (!this.saved.enabled || this.link) return this.announce()
    this.link = new RelayLink(this.address, this.relay(), this.outbox, {
      frame: (envelope) => { try { this.receive(envelope) } catch (error) { this.log(String((error as Error)?.stack ?? error)) } },
      state: () => this.announce(),
      reopened: () => { for (const id of this.sessions.openDevices()) { this.outbox.collapse(id); this.sentFacts.delete(id) } },
      resync: (id) => { this.sentFacts.delete(id); return this.sealed(id, { p: 1, k: 'resync' }) },
      log: (text) => this.log(text),
    })
    this.link.start()
    this.announce()
  }

  private stop(): void {
    const { link } = this
    this.link = undefined
    link?.stop()
    clearTimeout(this.inventoryTimer)
    this.inventoryTimer = undefined
    this.outbox.clear()
    this.watching.clear()
    this.sentFacts.clear()
    this.endPairing()
  }

  dispose(): void {
    this.saved.enabled = false
    this.stop()
  }

  attached(): void {
    this.joining = false
    this.announce()
  }

  private get address(): Buffer {
    return decodeAddress(this.saved.agentId)
  }

  private announce(): void {
    const { offer, asking } = this
    this.hub.sendProject({
      type: 'remoteState', state: this.link?.state ?? 'idle', enabled: this.saved.enabled, relay: this.relay(), agentId: this.saved.agentId,
      ...(this.keys ? { fingerprint: fingerprint(this.keys.publicKey) } : {}),
      keysKept: this.keysKept, devices: this.saved.devices,
      ...(offer && !offer.used ? { pairing: { url: offer.url, expiresAt: offer.expiresAt } } : {}),
      ...(asking ? { pending: { deviceId: asking.deviceId, label: asking.label, fingerprint: asking.fingerprint } } : {}),
    })
  }

  // --- Pairing ------------------------------------------------------------------

  private async startPairing(): Promise<void> {
    await this.load()
    if (!this.keys) return
    this.endPairing()
    const secret = newSecret()
    const timer = setTimeout(() => { if (!this.asking) { this.endPairing(); this.announce() } }, OFFER_LIFETIME_MS)
    this.offer = {
      secret, timer, attempts: 0, used: false, expiresAt: Date.now() + OFFER_LIFETIME_MS,
      url: offerUrl(this.relay(), this.saved.agentId, secret, fingerprint(this.keys.publicKey)),
    }
    this.announce()
  }

  private endPairing(): void {
    clearTimeout(this.offer?.timer)
    this.offer = undefined
    this.asking = undefined
  }

  private pairInit(deviceId: string, payload: Json): void {
    const { offer, keys } = this
    if (!offer || !keys || offer.used || Date.now() > offer.expiresAt) return
    const { staticPub, ephemeralPub, proof, label } = payload
    if (typeof staticPub !== 'string' || typeof ephemeralPub !== 'string' || typeof proof !== 'string') return
    const { agentId } = this.saved
    if (!sameBytes(deviceProof(offer.secret, agentId, staticPub, ephemeralPub, deviceId), Buffer.from(proof, 'base64'))) {
      this.log('a pairing proof did not check out')
      if (++offer.attempts >= MAX_ATTEMPTS) { this.endPairing(); this.announce() }
      return
    }
    const theirs = decodePublic(staticPub)
    const passing = decodePublic(ephemeralPub)
    if (!theirs || !passing) return

    const own = generateKeys()
    const agentPub = encodePublic(own.publicKey)
    offer.used = true
    this.asking = {
      deviceId, agentPub, fingerprint: fingerprint(theirs),
      // The device names itself, and the name is shown next to the button that lets it in.
      label: (typeof label === 'string' ? label : '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'A device',
      keys: derive(agree(keys.privateKey, theirs), agree(own.privateKey, passing), offer.secret, { agentId, deviceId, agentEphemeralPub: agentPub, deviceEphemeralPub: ephemeralPub }),
      proof: agentProof(offer.secret, agentId, deviceId, encodePublic(keys.publicKey), agentPub),
    }
    this.announce()
  }

  private async approve(): Promise<void> {
    const { asking, keys } = this
    if (!asking || !keys) return
    this.endPairing()
    const { deviceId } = asking
    const secret = asking.keys.auth.toString('base64')
    this.keysKept = await this.hub.at.secrets.set(this.secretName(deviceId), secret).then(async () => (await this.hub.at.secrets.get(this.secretName(deviceId))) === secret).catch(() => false)
    // Turned off while the keychain was thinking: nothing is let in after that.
    if (!this.saved.enabled) return void this.hub.at.secrets.set(this.secretName(deviceId), undefined)
    this.secrets.set(deviceId, asking.keys.auth)
    this.sessions.install(deviceId, asking.keys)
    const now = Date.now()
    this.saved.devices = [...this.saved.devices.filter(({ id }) => id !== deviceId), { id: deviceId, label: asking.label, fingerprint: asking.fingerprint, pairedAt: now, lastSeenAt: now }]
    this.saved.revoked = this.saved.revoked.filter((id) => id !== deviceId)
    this.save()
    this.sendPlain(deviceId, {
      p: 1, k: 'pairAck', agentId: this.saved.agentId, label: `${this.hub.at.projectName} - VS Code on ${hostname().split('.')[0]}`,
      staticPub: encodePublic(keys.publicKey), ephemeralPub: asking.agentPub, proof: asking.proof.toString('base64'),
    })
    this.announce()
  }

  private revoke(deviceId: string): void {
    const farewell = this.sealed(deviceId, { p: 1, k: 'revoked' })
    this.outbox.forget(deviceId)
    if (farewell) { this.outbox.offerUrgent(deviceId, farewell); this.link?.flush() }
    this.outbox.forget(deviceId)
    this.sessions.close(deviceId)
    this.secrets.delete(deviceId)
    for (const map of [this.watching, this.lastHeard, this.handshakes, this.staleAt, this.sentFacts]) map.delete(deviceId)
    this.limits.forget(deviceId)
    this.parts.forget(deviceId)
    this.saved.devices = this.saved.devices.filter(({ id }) => id !== deviceId)
    this.saved.revoked = [...this.saved.revoked.filter((id) => id !== deviceId), deviceId].slice(-HEADSTONES)
    this.save()
    void this.hub.at.secrets.set(this.secretName(deviceId), undefined).catch((error) => this.log(`a key was not deleted: ${(error as Error).message}`))
    this.announce()
  }

  // --- What arrives ---------------------------------------------------------------

  private receive(envelope: Envelope): void {
    if (envelope.type === CONTROL) return
    // A frame that says nothing of the device but its address, so the address is the device.
    const deviceId = encodeAddress(envelope.from)
    if (!this.sessions.isOpen(deviceId)) {
      const payload = parse(envelope.body)
      if (payload?.['k'] === 'pairInit') this.pairInit(deviceId, payload)
      else if (payload?.['k'] === 'sessionInit') this.sessionInit(deviceId, payload)
      return
    }
    const opened = this.sessions.open(deviceId, envelope)
    if (opened.kind === 'replayed') return
    if (opened.kind === 'unreadable') {
      const payload = parse(envelope.body)
      if (payload?.['k'] === 'sessionInit') return this.sessionInit(deviceId, payload)
      const now = Date.now()
      if (now - (this.staleAt.get(deviceId) ?? 0) < STALE_EVERY_MS) return
      this.staleAt.set(deviceId, now)
      return this.sendPlain(deviceId, { p: 1, k: 'sessionStale' })
    }
    this.lastHeard.set(deviceId, Date.now())
    if (opened.first) this.sentFacts.delete(deviceId)
    if (!this.limits.allowBytes(deviceId, opened.bytes.length)) return this.log('a device is sending more than its share')
    const payload = parse(opened.bytes)
    if (payload) this.take(deviceId, payload)
  }

  private sessionInit(deviceId: string, payload: Json): void {
    const devicePub = payload['ephemeralPub']
    if (typeof devicePub !== 'string' || !devicePub) return
    const auth = this.secrets.get(deviceId)
    if (!auth) {
      if (this.saved.revoked.includes(deviceId) && this.limits.allow(deviceId, 'revoked')) this.sendPlain(deviceId, { p: 1, k: 'revoked' })
      return
    }
    const ack = (agentPub: string) => this.sendPlain(deviceId, { p: 1, k: 'sessionAck', ephemeralPub: agentPub, for: devicePub })
    const had = this.handshakes.get(deviceId)
    if (had?.devicePub === devicePub && this.sessions.isOpen(deviceId)) return ack(had.agentPub)
    if (!this.limits.allow(deviceId, 'sessionInit')) return
    const passing = decodePublic(devicePub)
    if (!passing) return
    const own = generateKeys()
    const agentPub = encodePublic(own.publicKey)
    this.sessions.offer(deviceId, resume(auth, agree(own.privateKey, passing), { agentId: this.saved.agentId, deviceId, agentEphemeralPub: agentPub, deviceEphemeralPub: devicePub }))
    this.handshakes.set(deviceId, { devicePub, agentPub })
    ack(agentPub)
    const device = this.saved.devices.find(({ id }) => id === deviceId)
    if (device) { device.lastSeenAt = Date.now(); this.save() }
    this.announce()
  }

  private take(deviceId: string, payload: Json): void {
    switch (payload['k']) {
      case 'inventory': this.sendInventory(deviceId); return this.sendFacts(deviceId, true)
      case 'subscribe': return this.subscribe(deviceId, payload)
      case 'cmd': return this.command(deviceId, payload)
      case 'part': {
        const taken = this.parts.take(deviceId, payload)
        if (taken.kind === 'refused') this.log(taken.why)
        if (taken.kind !== 'whole') return
        const whole = parse(Buffer.from(taken.text))
        return whole && mayArriveInParts(whole) ? this.command(deviceId, whole) : this.log('a message that may not arrive in parts did')
      }
      // Each window answers for its own project and no other, so there is nothing to open from here.
      case 'openProject': return this.sendBody(deviceId, { p: 1, k: 'projectOpened', s: String(payload['s'] ?? ''), ok: false, error: "That project is no longer on this IDE's list." })
      case 'recentHistory':
        if (this.limits.allow(deviceId, 'recentHistory')) this.sendBody(deviceId, { p: 1, k: 'event', pj: String(payload['pj'] ?? ''), b: { type: 'history', entries: [] } })
    }
  }

  private subscribe(deviceId: string, { pj, s, q }: Json): void {
    if (pj !== this.projectKey || typeof s !== 'string') return
    this.watching.set(deviceId, s)
    this.sentFacts.delete(deviceId)
    this.sendFacts(deviceId)
    this.handOver(deviceId, s, Number.isSafeInteger(q) ? q : 0)
  }

  private handOver(deviceId: string, sessionId: string, since: number): void {
    const tab = this.hub.tabs().find(({ id }) => id === sessionId)
    if (!tab) return
    for (const message of catchUp(tab, since)) this.sendEvent(deviceId, message)
    this.link?.flush()
  }

  private command(deviceId: string, { pj, b }: Json): void {
    if (pj !== this.projectKey || !b || typeof b !== 'object' || Array.isArray(b)) return
    const message = admit(b as Json)
    if (!message) return this.log(`a device asked for something a phone may not: ${String((b as Json)['type']).slice(0, 40)}`)
    if (!this.limits.allow(deviceId, message.type)) return this.log(`a device asks too often: ${message.type}`)
    const reply = (answer: Json) => { this.sendEvent(deviceId, forPhone(answer)); this.link?.flush() }
    // The panel's own way in, and the panel's alone: what a phone needs it gets by subscribing.
    if (message.type === 'ready') return
    if (message.type === 'accountList' && !this.hub.projectMessages().has('accounts')) return reply({ type: 'accounts', accounts: [], current: '' })
    if (message.type === 'prompt' || message.type === 'queuePrompt') {
      const { id, sessionId } = message
      if (id) {
        reply({ type: 'promptReceived', sessionId, id })
        if (!this.arrived.first(sessionId, id)) return
      }
    }
    void this.hub.receive(message, reply)
  }

  // --- What goes out ----------------------------------------------------------------

  private get projectKey(): string {
    // Of the path, so the same every time, and not the path: that stays on this machine.
    return createHash('sha256').update(`${this.saved.agentId}|${this.hub.at.cwd}`).digest('base64url').slice(0, 22)
  }

  private sealed(deviceId: string, body: Json | Buffer, type = SEALED): Buffer | undefined {
    return this.sessions.seal(deviceId, decodeAddress(deviceId), this.address, Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), type)
  }

  private sendPlain(deviceId: string, body: Json): void {
    this.outbox.offerUrgent(deviceId, buildFrame(SEALED, decodeAddress(deviceId), this.address, 0n, Buffer.from(JSON.stringify(body))))
    this.link?.flush()
  }

  private sendBody(deviceId: string, body: Json): void {
    const frame = this.sealed(deviceId, body)
    if (!frame) return
    this.outbox.offer(deviceId, frame)
    this.link?.flush()
  }

  private sendEvent(deviceId: string, message: Json): void {
    if (!this.sessions.isOpen(deviceId)) return
    const body = fitted(this.projectKey, message)
    if (!body) return this.log(`a message does not fit a frame: ${message['type']}`)
    const frame = this.sealed(deviceId, body)
    if (frame) this.outbox.offer(deviceId, frame)
  }

  /** A fact a device has not had yet, or has had in other words. */
  private sendFact(deviceId: string, trimmed: Json): void {
    let had = this.sentFacts.get(deviceId)
    if (!had) this.sentFacts.set(deviceId, (had = new Map()))
    const slot = slotOf(trimmed)
    const print = createHash('sha1').update(JSON.stringify(trimmed)).digest('base64')
    if (had.get(slot) === print) return
    if (had.size >= FACTS_REMEMBERED) had.clear()
    had.set(slot, print)
    this.sendEvent(deviceId, trimmed)
  }

  private sendFacts(deviceId: string, overview = false): void {
    const pref = (key: string) => this.hub.at.getState<any>('global', key)
    const facts: Json[] = [
      { type: 'locale', language: pref('language') ?? '', ideLanguage: this.hub.at.language },
      { type: 'calmColors', vivid: pref('calmVivid') ?? 100 },
      { type: 'customModels', models: pref('customModels') ?? [] },
      ...this.hub.projectMessages().values(),
    ]
    for (const fact of facts) if ((overview ? OVERVIEW : FACTS).has(fact['type'])) this.sendFact(deviceId, forPhone(fact))
    this.link?.flush()
  }

  private onTheLine(): string[] {
    const now = Date.now()
    return this.sessions.openDevices().filter((id) => now - (this.lastHeard.get(id) ?? 0) < AWAKE_MS)
  }

  /** Everything the hub sends to its panel goes by here. */
  sent(message: Json): void {
    const type: string = message['type']
    this.follow(type, message)
    if (type === 'init') this.joining = true
    if (this.joining || !this.link) return
    if (type === 'restoreStarted') this.restoring = message['sessionId']
    if (type === 'restoreFinished') {
      this.restoring = ''
      for (const [deviceId, sessionId] of this.watching) if (sessionId === message['sessionId']) this.handOver(deviceId, sessionId, 0)
    }
    if (this.restoring) return

    if (FACTS.has(type)) {
      const devices = OVERVIEW.has(type) ? new Set([...this.watching.keys(), ...this.onTheLine()]) : this.watching.keys()
      let trimmed: Json | undefined
      for (const deviceId of devices) this.sendFact(deviceId, (trimmed ??= forPhone(message)))
    } else if (FEED.has(type)) {
      for (const [deviceId, sessionId] of this.watching) if (sessionId === message['sessionId']) this.sendEvent(deviceId, message)
    } else return
    this.link.flush()
  }

  // --- The list of conversations ------------------------------------------------------

  private snapshot(id: string): Snapshot {
    let one = this.snapshots.get(id)
    if (!one) this.snapshots.set(id, (one = { status: 'idle', since: 0, workSince: 0, worked: false, agents: new Set() }))
    return one
  }

  private follow(type: string, message: Json): void {
    const id: string = message['sessionId'] ?? ''
    if (type === 'init') this.mode = message['preferences']?.mode ?? ''
    if (type === 'newTabDefaults') this.mode = message['mode'] ?? ''
    if (type === 'status') {
      const one = this.snapshot(id)
      if (one.status === 'running' && message['state'] === 'idle') one.worked = true
      if (message['state'] === 'running') one.worked = false
      one.status = message['state']
      this.moved(one)
    }
    if (type === 'processExited') {
      const one = this.snapshot(id)
      one.agents.clear()
      this.moved(one)
      if (this.hub.tabs().find((tab) => tab.id === id)?.crashed) this.push(id, 'trouble')
    }
    if (type === 'error') this.push(id, reasonOfError(String(message['message'] ?? '')))
    if (type === 'sessions') this.followTabs()
    if (['sessions', 'status', 'sessionTitle', 'conversation', 'models', 'customModels', 'newTabDefaults', 'voiceConfig'].includes(type)) this.listChanged()
  }

  private followTabs(): void {
    const tabs = this.hub.tabs()
    const ids = new Set(tabs.map(({ id }) => id))
    for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id)
    this.arrived.keep(ids)
    const waiting = new Set(tabs.flatMap((tab) => [...tab.pending.values()].map(({ requestId }) => requestId)))
    for (const id of this.pending) if (!waiting.has(id)) this.pending.delete(id)
    for (const tab of tabs) for (const { requestId, kind, tool } of tab.pending.values()) {
      if (this.pending.has(requestId)) continue
      this.pending.add(requestId)
      const one = this.snapshot(tab.id)
      one.since = Date.now()
      this.push(tab.id, kind === 'ask' ? 'question' : kind, tool, requestId)
    }
  }

  private moved(one: Snapshot): void {
    one.since = Date.now()
    const working = one.status === 'running' || one.agents.size > 0
    one.workSince = working ? one.workSince || one.since : 0
  }

  line(tab: Tab, event: Json): void {
    const limit = limitOf(event)
    if (limit) this.push(tab.id, limit.reason, '', `${limit.reason} ${limit.key}`)
    if (event['type'] !== 'system' || !event['task_id']) return
    const one = this.snapshot(tab.id)
    if (event['subtype'] === 'task_started' && event['task_type'] !== 'local_bash') one.agents.add(event['task_id'])
    else if (event['subtype'] !== 'task_notification' || !one.agents.delete(event['task_id'])) return
    this.moved(one)
    this.listChanged()
  }

  private listChanged(): void {
    if (!this.link || this.inventoryTimer) return
    this.inventoryTimer = setTimeout(() => {
      this.inventoryTimer = undefined
      for (const id of this.onTheLine()) this.sendInventory(id)
    }, INVENTORY_MS)
  }

  private sendInventory(deviceId: string): void {
    const pref = <T>(key: string, fallback: T): T => this.hub.at.getState<T>('global', key) ?? fallback
    const kept = this.hub.projectMessages()
    const models = kept.get('models')?.['models']
    this.sendBody(deviceId, {
      p: 1, k: 'inventory', at: Date.now(), caps: ['parts', ...(kept.has('scenarioLive') ? ['tellHead'] : [])],
      ...(models ? { models } : {}),
      prefs: { model: pref('newTabModel', '') || pref('lastModel', ''), effort: pref('newTabEffort', '') || pref('lastEffort', 'auto'), mode: this.mode || pref('mode', '') || 'manual' },
      customModels: pref('customModels', []), voice: pref('voice.enabled', false),
      projects: [{
        key: this.projectKey, name: this.hub.at.projectName,
        sessions: this.hub.tabs().map((tab) => {
          const { since, agents, workSince, worked } = this.snapshot(tab.id)
          const waits = [...tab.pending.values()][0]
          return {
            id: tab.id, title: tab.data.title, groupId: tab.data.groupId, depth: tab.data.depth, titleSource: tab.data.titleSource, status: tab.status, awaitsYou: Boolean(waits),
            ...(waits ? { awaits: waits.kind === 'permission' ? 'perm' : waits.kind } : {}),
            ...(since ? { since } : {}), ...(agents.size ? { agents: agents.size } : {}), ...(workSince ? { workSince } : {}),
            worked, crashed: tab.crashed, ...(tab.data.conversationId ? { conversation: tab.data.conversationId } : {}), q: tab.lastSeq,
          }
        }),
      }],
      recents: [],
    })
  }

  // --- A phone in a pocket ----------------------------------------------------------

  private push(sessionId: string, reason: Reason, tool = '', once = `${sessionId} ${reason}`): void {
    if (!this.link || this.saved.devices.length === 0) return
    const now = Date.now()
    // A limit is said once for its window; a failure comes as two messages, and is one.
    const again = once === `${sessionId} ${reason}` ? 5000 : 24 * 3_600_000
    for (const [key, at] of this.pushed) if (now - at > 24 * 3_600_000) this.pushed.delete(key)
    if (now - (this.pushed.get(once) ?? 0) < again) return
    this.pushed.set(once, now)
    const { at } = this.hub
    const title = pushTitle(reason, at.getState<string>('global', 'language') || at.language, reason === 'trouble' ? at.projectName : tool)
    for (const { id } of this.saved.devices) {
      if (now - (this.lastHeard.get(id) ?? 0) <= AWAKE_MS) continue
      const frame = this.sealed(id, { reason, title, project: at.projectName, agentId: this.saved.agentId, sessionId }, PUSH)
      if (frame) this.outbox.offerUrgent(id, frame)
    }
    this.link.flush()
  }
}

const parse = (body: Uint8Array): Json | undefined => {
  try {
    const value = JSON.parse(Buffer.from(body).toString('utf8'))
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch { return undefined }
}

export const remote = (hub: HubAccess): RemoteAgent => new RemoteAgent(hub)

