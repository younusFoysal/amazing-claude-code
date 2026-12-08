import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { admit, ALLOWED, ArrivedMessages, PER_MINUTE, RemoteLimits } from '../src/remote/commands'
import * as ours from '../src/remote/crypto'
import { catchUp, fitted, forPhone, tailOf } from '../src/remote/feed'
import { Backoff, classify, isSecure } from '../src/remote/link'
import { RemoteOutbox } from '../src/remote/outbox'
import { MAX_CHARS, mayArriveInParts, RemoteParts } from '../src/remote/parts'
import { limitOf, pushTitle, reasonOfError } from '../src/remote/push'
import { DeviceSessions, ReplayWindow } from '../src/remote/sessions'
import { buildFrame, decodeAddress, encodeAddress, FRAME_BODY_BYTES, MAX_FRAME_BYTES, parseFrame, PUSH, SEALED } from '../src/remote/wire'
import { Tab } from '../src/tab'

const hex = (text: string) => Buffer.from(text, 'hex')
const range = (from: number, to: number) => Buffer.from(Array.from({ length: to - from + 1 }, (_, i) => from + i))
const kotlin = (name: string) => readFileSync(join(__dirname, '../../src/main/kotlin/io/github/crmapache/amazingclaudecode/remote', name), 'utf8')
// Through a variable: the phone's code is checked by its own tsconfig, not by this one.
const phone = (name: string): Promise<any> => import(/* @vite-ignore */ join(__dirname, '../../webview/src/core', name))

describe('the cryptography', () => {
  it('keeps to RFC 5869', () => {
    expect(ours.hkdf(range(0, 12), Buffer.alloc(22, 0x0b), range(0xf0, 0xf9), 42).toString('hex')).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865')
    expect(ours.hkdf(range(0x60, 0xaf), range(0, 0x4f), range(0xb0, 0xff), 82).toString('hex')).toBe('b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71cc30c58179ec3e87c14c01d5c1f3434f1d87')
    expect(ours.hkdf(Buffer.alloc(0), Buffer.alloc(22, 0x0b), '', 42).toString('hex')).toBe('8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8')
    expect(createHmac('sha256', range(0, 12)).update(Buffer.alloc(22, 0x0b)).digest()).toEqual(hex('077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5'))
  })

  it('agrees with the phone on every key, proof, frame and fingerprint', async () => {
    const [theirs, frames] = [await phone('crypto.ts'), await phone('frame.ts')]
    const agent = ours.generateKeys()
    const agentPub = ours.encodePublic(agent.publicKey)
    const device = await theirs.generateKeyPair(true)
    const devicePub = await theirs.exportPublic(device.publicKey)
    const shared = ours.agree(agent.privateKey, ours.decodePublic(devicePub)!)
    expect(Buffer.from(await theirs.agree(device.privateKey, await theirs.importPublic(agentPub)))).toEqual(shared)
    expect(await theirs.fingerprint(agentPub)).toBe(ours.fingerprint(agent.publicKey))

    const secret = ours.newSecret()
    expect(Buffer.from(await theirs.deviceProof(secret, 'a', 'b', 'c', 'd'))).toEqual(ours.deviceProof(secret, 'a', 'b', 'c', 'd'))
    expect(Buffer.from(await theirs.agentProof(secret, 'a', 'd', 'b', 'c'))).toEqual(ours.agentProof(secret, 'a', 'd', 'b', 'c'))

    const auth = Buffer.from(await theirs.longLivedAuth(device.privateKey, agentPub))
    const parties = { agentId: 'A', deviceId: 'D', agentEphemeralPub: agentPub, deviceEphemeralPub: devicePub }
    expect(ours.derive(shared, shared, secret, parties).auth).toEqual(auth)
    const mine = ours.resume(auth, shared, parties)
    const its = await theirs.resumeSession(auth, shared, 'A', 'D', agentPub, devicePub)

    const [to, from] = [Buffer.alloc(16, 1), Buffer.alloc(16, 2)]
    const header = buildFrame(SEALED, to, from, 7n, Buffer.alloc(0))
    expect(Buffer.from(frames.headerOf(SEALED, to, from, 7n))).toEqual(header)
    const sealed = ours.seal(mine.toDevice, mine.prefixToDevice, 7n, header, Buffer.from('hello'))
    expect(Buffer.from(await theirs.unseal(its.fromAgent, its.noncePrefixFromAgent, 7n, header, sealed)).toString()).toBe('hello')
    const back = Buffer.from(await theirs.seal(its.toAgent, its.noncePrefixToAgent, 8n, header, Buffer.from('back')))
    expect(ours.unseal(mine.toAgent, mine.prefixToAgent, 8n, header, back)?.toString()).toBe('back')
  })

  it('will not open what was altered, re-addressed or relabelled', () => {
    const [key, prefix, header] = [Buffer.alloc(32, 9), Buffer.alloc(4, 1), Buffer.alloc(42, 3)]
    const sealed = ours.seal(key, prefix, 1n, header, Buffer.from('x'))
    expect(ours.unseal(key, prefix, 1n, header, sealed)?.toString()).toBe('x')
    expect(ours.unseal(key, prefix, 2n, header, sealed)).toBeUndefined()
    expect(ours.unseal(key, prefix, 1n, Buffer.alloc(42, 4), sealed)).toBeUndefined()
    expect(ours.unseal(key, prefix, 1n, header, Buffer.concat([sealed.subarray(0, -1), Buffer.of(sealed.at(-1)! ^ 1)]))).toBeUndefined()
    expect(ours.unseal(key, prefix, 1n, header, Buffer.alloc(3))).toBeUndefined()
  })

  it('keeps keys across a restart and refuses another curve', () => {
    const keys = ours.generateKeys()
    expect(ours.encodePublic(ours.decodeKeys(ours.encodeKeys(keys))!.publicKey)).toBe(ours.encodePublic(keys.publicKey))
    expect(ours.decodeKeys('junk')).toBeUndefined()
    expect(ours.decodePublic('junk')).toBeUndefined()
  })

  it('puts the secret of a code where a browser never sends it', () => {
    const url = new URL(ours.offerUrl('wss://relay.example/', 'AGENT', Buffer.alloc(16), 'AAAA BBBB CCCC DDDD'))
    expect(url.origin + url.pathname + url.search).toBe('https://relay.example/p')
    expect(url.hash).toBe('#1.AGENT.AAAAAAAAAAAAAAAAAAAAAA.AAAABBBBCCCCDDDD')
  })
})

describe('frames and keys in use', () => {
  it('reads what it wrote and nothing else', () => {
    const frame = buildFrame(PUSH, Buffer.alloc(16, 1), Buffer.alloc(16, 2), 5n, Buffer.from('b'))
    expect(parseFrame(frame)).toMatchObject({ type: PUSH, counter: 5n })
    expect(() => parseFrame(frame.subarray(0, 41))).toThrow()
    expect(() => parseFrame(Buffer.alloc(MAX_FRAME_BYTES + 1, 1))).toThrow()
    expect(() => parseFrame(Buffer.concat([Buffer.of(2), frame.subarray(1)]))).toThrow()
    expect(decodeAddress(encodeAddress(Buffer.alloc(16, 7)))).toEqual(Buffer.alloc(16, 7))
    for (const bad of ['', 'short', '../../../etc/passwd1234']) expect(() => decodeAddress(bad)).toThrow()
  })

  it('takes a counter once, late ones included', () => {
    const window = new ReplayWindow()
    expect([10n, 12n, 11n, 11n, 10n, 100n, 37n, 36n, 36n, -1n].map((one) => window.accept(one))).toEqual([true, true, true, false, false, true, true, false, false, false])
  })

  const [AGENT, DEVICE] = [Buffer.alloc(16, 1), Buffer.alloc(16, 2)]
  const keysOf = (n: number) => ({ toDevice: Buffer.alloc(32, n), toAgent: Buffer.alloc(32, n + 1), prefixToDevice: Buffer.alloc(4), prefixToAgent: Buffer.alloc(4), auth: Buffer.alloc(32) })
  const said = (n: number, counter: bigint) => {
    const header = buildFrame(SEALED, AGENT, DEVICE, counter, Buffer.alloc(0))
    return parseFrame(buildFrame(SEALED, AGENT, DEVICE, counter, ours.seal(Buffer.alloc(32, n + 1), Buffer.alloc(4), counter, header, Buffer.from('hi'))))
  }

  it('does not let a handshake in the open replace keys in use', () => {
    const sessions = new DeviceSessions()
    sessions.install('d', keysOf(1))
    expect(sessions.open('d', said(1, 1n))).toMatchObject({ kind: 'body', first: true })
    sessions.offer('d', keysOf(50))
    expect(sessions.open('d', said(1, 2n))).toMatchObject({ kind: 'body', first: false })
    expect(sessions.open('d', said(90, 1n)).kind).toBe('unreadable')
    expect(sessions.open('d', said(50, 1n))).toMatchObject({ kind: 'body', first: true })
    expect(sessions.open('d', said(50, 1n)).kind).toBe('replayed')
    expect(sessions.open('d', said(1, 3n)).kind).toBe('unreadable')
  })

  it('is not moved by a made-up counter', () => {
    const sessions = new DeviceSessions()
    sessions.install('d', keysOf(1))
    sessions.open('d', said(1, 1n))
    expect(sessions.open('d', { ...said(1, 2n), counter: 2n ** 62n }).kind).toBe('unreadable')
    expect(sessions.open('d', said(1, 2n)).kind).toBe('body')
  })

  it('never seals twice under one counter', () => {
    const sessions = new DeviceSessions()
    sessions.install('d', keysOf(1))
    const counters = [1, 2, 3].map(() => parseFrame(sessions.seal('d', DEVICE, AGENT, Buffer.from('x'))!).counter)
    expect(counters).toEqual([1n, 2n, 3n])
    sessions.close('d')
    expect(sessions.seal('d', DEVICE, AGENT, Buffer.from('x'))).toBeUndefined()
  })
})

describe('what a phone may do', () => {
  it('is what the plugin allows less what only the desk may, as often as the plugin allows it', () => {
    const block = /ALLOWED[^=]*= setOf\(([\s\S]*?)\n {4}\)/.exec(kotlin('RemoteCommands.kt'))![1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '')
    const desk = ['mcpAdd', 'mcpRemove']
    expect([...ALLOWED].sort()).toEqual([...block.matchAll(/"(\w+)"/g)].map((match) => match[1]!).filter((type) => !desk.includes(type)).sort())
    const limits = [...kotlin('RemoteLimits.kt').matchAll(/"(\w+)" to (\d+)/g)].map((match) => [match[1], Number(match[2])])
    expect(limits.length).toBeGreaterThan(20)
    for (const [kind, count] of limits) if (!desk.includes(kind as string)) expect([kind, PER_MINUTE[kind as string]]).toEqual([kind, count])
  })

  it('refuses everything else', () => {
    for (const type of ['mcpAdd', 'mcpRemove', 'setMode', 'setDefaultMode', 'bash', 'pluginInstall', 'marketplaceAdd', 'setRemoteEnabled', 'approvePairing', 'revokeDevice', 'openFile', 'setExecutablePath', 'deleteConversation', 'revertChanges', 'nameSession', 'nonsense', '__proto__', '']) {
      expect([type, admit({ type, sessionId: 'main' })]).toEqual([type, undefined])
    }
    expect(admit({ type: ['prompt'] })).toBeUndefined()
  })

  it('makes a lasting yes a single one, and a doubt a no', () => {
    const decide = (decision: unknown) => (admit({ type: 'permissionDecision', id: '1', decision }) as any)?.decision
    expect(['once', 'always', 'deny', 'anything'].map(decide)).toEqual(['once', 'once', 'deny', 'deny'])
    expect(decide({})).toBeUndefined()
    expect(admit({ type: 'planDecision', sessionId: 'main', id: '1', decision: 'bypass' })).toMatchObject({ decision: 'keepPlanning' })
  })

  it('strips what is the desk\'s own, and what could be a flag', () => {
    expect(admit({ type: 'prompt', sessionId: 'main', text: 'hi', editor: true, images: [{ mediaType: 'image/png', data: 'x', path: '/etc' }, 5], evil: 1 }))
      .toEqual({ type: 'prompt', sessionId: 'main', text: 'hi', images: [{ mediaType: 'image/png', data: 'x' }] })
    const open = (over: object) => admit({ type: 'newSession', sessionId: 's', kind: 'main', title: 't', ...over })
    expect(open({ mode: 'bypassPermissions', model: '' })).toEqual({ type: 'newSession', sessionId: 's', kind: 'main', title: 't' })
    expect(open({ mode: 'yolo' })).not.toHaveProperty('mode')
    expect(open({ model: '--dangerously-skip-permissions' })).toBeUndefined()
    expect(open({ effort: 'high --x' })).toBeUndefined()
    const modes = (mode: string) => (admit({ type: 'scenarioSave', scope: 'project', scenario: { head: { permissionMode: mode }, stages: [{ cards: [{ permissionMode: mode, prompt: 'x' }] }] } }) as any).scenario
    expect(modes(' bypassPermissions')).toEqual({ head: { permissionMode: 'default' }, stages: [{ cards: [{ permissionMode: 'default', prompt: 'x' }] }] })
    expect(modes('')).toEqual({ head: { permissionMode: '' }, stages: [{ cards: [{ permissionMode: '', prompt: 'x' }] }] })
    expect(modes('plan').head.permissionMode).toBe('plan')
    expect(admit({ type: 'stop', sessionId: '../x' })).toBeUndefined()
  })

  it('has its limits, apart for each device', () => {
    const limits = new RemoteLimits()
    const asked = Array.from({ length: 12 }, () => limits.allow('a', 'prompt', 1000))
    expect(asked.filter(Boolean)).toHaveLength(10)
    expect(limits.allow('b', 'prompt', 1000)).toBe(true)
    expect(limits.allow('a', 'prompt', 62_000)).toBe(true)
    expect(limits.allowBytes('a', 256 * 1024 + 1, 0)).toBe(false)
    expect(Array.from({ length: 40 }, () => limits.allowBytes('a', 256 * 1024, 0)).filter(Boolean)).toHaveLength(32)
  })

  it('hears a message once however many times it is sent', () => {
    const arrived = new ArrivedMessages()
    expect([arrived.first('s', '1'), arrived.first('s', '1'), arrived.first('t', '1')]).toEqual([true, false, true])
  })
})

describe('parts', () => {
  it('come together in any order', () => {
    const parts = new RemoteParts()
    expect(parts.take('d', { id: 'x', i: 1, n: 2, d: 'b' })).toEqual({ kind: 'waiting' })
    expect(parts.take('d', { id: 'x', i: 1, n: 2, d: 'b' })).toEqual({ kind: 'waiting' })
    expect(parts.take('other', { id: 'x', i: 0, n: 2, d: 'z' })).toEqual({ kind: 'waiting' })
    expect(parts.take('d', { id: 'x', i: 0, n: 2, d: 'a' })).toEqual({ kind: 'whole', text: 'ab' })
  })

  it('are bounded', () => {
    let now = 0
    const parts = new RemoteParts(() => now)
    for (const bad of [{ id: 'x', i: 0, n: 41, d: '' }, { id: 'x', i: 2, n: 2, d: '' }, { id: '../x', i: 0, n: 2, d: '' }, { id: 'x', i: 0.5, n: 2, d: '' }, { id: 'x', i: 0, n: 2 }]) expect(parts.take('d', bad).kind).toBe('refused')
    expect(parts.take('d', { id: 'big', i: 0, n: 2, d: 'x'.repeat(MAX_CHARS + 1) }).kind).toBe('refused')
    parts.take('d', { id: 'slow', i: 0, n: 2, d: 'a' })
    now = 4 * 60_000
    expect(parts.take('d', { id: 'slow', i: 1, n: 2, d: 'b' }).kind).toBe('waiting')
    expect(mayArriveInParts({ k: 'cmd', b: { type: 'prompt' } })).toBe(true)
    expect(mayArriveInParts({ k: 'cmd', b: { type: 'mcpAdd' } })).toBe(false)
  })
})

describe('the line', () => {
  it('drops a queue that overflows for one word about it, and keeps the push', () => {
    const outbox = new RemoteOutbox(3, 1000)
    for (let i = 0; i < 6; i++) outbox.offer('a', Buffer.from(String(i)))
    outbox.offer('b', Buffer.from('b'))
    outbox.offerUrgent('a', Buffer.from('push'))
    const out: string[] = []
    for (let frame; (frame = outbox.next((id) => Buffer.from(`resync ${id}`))); ) out.push(frame.toString())
    expect(out).toEqual(['resync a', 'push', 'b'])
  })

  it('goes only where nobody can listen', () => {
    expect(['wss://relay.example', 'ws://localhost:1', 'ws://127.0.0.1:1', 'ws://localhost.example.com', 'ws://relay.example', 'https://x', 'junk'].map(isSecure)).toEqual([true, true, true, false, false, false, false])
  })

  it('waits longer each time, and not at all when told to go away', () => {
    const backoff = new Backoff(() => 0.5)
    expect([1, 2, 3].map(() => backoff.next('network'))).toEqual([1000, 2000, 4000])
    for (let i = 0; i < 20; i++) backoff.next('network')
    expect(backoff.next('network')).toBe(60_000)
    expect(backoff.next('fatal')).toBeUndefined()
    expect(Array.from({ length: 6 }, () => backoff.next('displaced'))).toEqual([5000, 5000, 5000, 5000, 5000, undefined])
    expect([4009, 4001, 4002, 1013, 1006].map(classify)).toEqual(['displaced', 'fatal', 'fatal', 'relay', 'network'])
  })
})

describe('what a phone is sent', () => {
  const tab = () => new Tab({ id: 'main', title: 't', titleSource: 'default', groupId: 'main', depth: 0, conversationId: 'c', model: '', effort: '', mode: 'manual' })

  it('is without this machine\'s keys and paths', () => {
    expect(forPhone({ type: 'mcpServers', servers: [{ name: 'a', command: 'x --token=secret' }] })['servers'][0].command).toBe('')
    expect(forPhone({ type: 'marketplaces', marketplaces: [{ source: 'directory: /Users/me/x' }, { source: 'github: a/b' }] })['marketplaces'].map((one: any) => one.source)).toEqual(['a local path', 'github: a/b'])
    expect(forPhone({ type: 'scenarios', scenarios: [{ stages: [{ cards: [{ prompt: 'p', title: 'x' }] }] }], runs: [] })['scenarios'][0]).toMatchObject({ trimmed: true, stages: [{ cards: [{ prompt: '', title: 'x' }] }] })
  })

  it('fits a frame, with the words cut last', () => {
    const answer = 'w'.repeat(20_000)
    const message = { type: 'agent', event: { type: 'user', message: { content: [{ type: 'text', text: answer }, { type: 'tool_result', content: 'r'.repeat(400_000) }] } } }
    const bytes = fitted('k', message)!
    expect(bytes.length).toBeLessThanOrEqual(FRAME_BODY_BYTES)
    expect(bytes.toString()).toContain(answer)
    const page = fitted('k', { type: 'historyPage', entries: Array.from({ length: 400 }, (_, i) => ({ uuid: `u${i}`, text: 'x'.repeat(1000) })) })!
    const { entries, cursor } = JSON.parse(page.toString()).b
    expect(entries.at(-1).uuid).toBe('u399')
    expect(cursor).toBe(entries[0].uuid)
  })

  it('is the end of the conversation, with the agents thinned and not the talk', () => {
    const one = tab()
    for (let i = 0; i < 100; i++) one.record({ type: 'agent', sessionId: 'main', event: { type: 'assistant', parent_tool_use_id: 'x', n: i } })
    one.record({ type: 'bashResult', sessionId: 'main', stdout: 'private' })
    for (let i = 0; i < 10; i++) one.record({ type: 'agent', sessionId: 'main', event: { type: 'assistant' } })
    const { entries, truncated } = tailOf(one, 0)
    expect([entries.length, truncated]).toEqual([40, false])
    expect(JSON.stringify(entries)).not.toContain('private')
    for (let i = 0; i < 400; i++) one.record({ type: 'agent', sessionId: 'main', event: { type: 'assistant' } })
    expect(tailOf(one, 0).truncated).toBe(true)
    expect(tailOf(one, one.lastSeq - 5).entries).toHaveLength(5)
  })

  it('does not take a number from before a wipe for one of after it', () => {
    const one = tab()
    for (let i = 0; i < 5; i++) one.record({ type: 'status', sessionId: 'main' })
    one.wipe()
    one.record({ type: 'status', sessionId: 'main' })
    expect(catchUp(one, 3)[0]).toMatchObject({ type: 'restoreStarted', from: 0 })
    expect(catchUp(one, 6)[0]).toMatchObject({ from: 6 })
  })

  it('says on a lock screen what it is about', () => {
    expect(pushTitle('permission', 'ru', 'Bash')).toBe('Разрешение: Bash')
    expect(pushTitle('trouble', 'xx', '$& project')).toBe('Something broke in $& project')
    expect([reasonOfError('usage limit reached'), reasonOfError('boom')]).toEqual(['rateLimit', 'trouble'])
    const event = (info: object) => ({ type: 'rate_limit_event', rate_limit_info: info })
    expect(limitOf(event({ status: 'rejected', resetsAt: 10 }), 5000)?.reason).toBe('rateLimit')
    expect(limitOf(event({ status: 'rejected', resetsAt: 10 }), 20_000)).toBeUndefined()
    expect(limitOf(event({ status: 'allowed', isUsingOverage: true }))?.reason).toBe('extraUsage')
  })
})
