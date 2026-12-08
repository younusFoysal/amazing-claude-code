import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { Hub } from '../src/hub'
import type { Json, Platform } from '../src/platform'
import { remote } from '../src/remote'

/**
 * The whole road: this host, the real relay on a port of this machine, and the phone app's own protocol code.
 * Claude alone is a stand-in, so that nothing is spent and it says the same thing every time.
 */
vi.mock('../../webview/src/mobile/storage', () => ({ rememberAgent: async () => {}, writeSetting: async () => {} }))

const CLAUDE = `#!${process.execPath}
const out = (one) => process.stdout.write(JSON.stringify(one) + '\\n')
if (process.argv[2] === 'auth') { out({ loggedIn: true }); process.exit(0) }
if (!process.argv.includes('stream-json')) process.exit(0)
const ID = 'c0000000-0000-4000-8000-000000000001'
const end = (text) => { out({ type: 'assistant', session_id: ID, message: { role: 'assistant', content: [{ type: 'text', text }] } }); out({ type: 'result', subtype: 'success', session_id: ID }) }
let buffered = ''
process.stdin.on('data', (chunk) => {
  const lines = (buffered + chunk).split('\\n')
  buffered = lines.pop()
  for (const line of lines) {
    const one = JSON.parse(line)
    if (one.type === 'control_request') out({ type: 'control_response', response: { subtype: 'success', request_id: one.request_id, response: one.request.subtype === 'side_question' ? { response: 'aside answer' } : {} } })
    if (one.type === 'control_response') end('verdict ' + JSON.stringify(one.response.response))
    if (one.type === 'user') {
      const text = one.message.content[0].text
      if (text === 'ask me') out({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } })
      else if (text === 'plan it') out({ type: 'control_request', request_id: 'r2', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'plan1', input: { plan: 'p' } } })
      else end('heard ' + text.length + ' with ' + (one.message.content.length - 1) + ' more')
    }
  }
})
process.stdin.on('end', () => process.exit(0))
`

const home = mkdtempSync(join(tmpdir(), 'remote-e2e-'))
const states = { workspace: new Map<string, unknown>(), global: new Map<string, unknown>() }
const secrets = new Map<string, string>()
const panel: Json[] = []
const log: string[] = []
let relay: ChildProcess
let url = ''
let hub: Hub
let phone: any
const links: { close(): void }[] = []

const platform = {
  cwd: home, projectName: 'Project', version: '1', soundsDir: home, language: 'en', storageDir: home,
  secrets: { get: async (key: string) => secrets.get(key), set: async (key: string, value?: string) => { if (value) secrets.set(key, value); else secrets.delete(key) } },
  warn: async () => false, post: (message: unknown) => { panel.push(message as Json) },
  // Through JSON, as the editor keeps it: an object shared with its storage would hide what was never saved.
  getState: (scope: 'workspace' | 'global', key: string) => { const text = states[scope].get(key); return text === undefined ? undefined : JSON.parse(text as string) },
  setState: (scope: 'workspace' | 'global', key: string, value: unknown) => { states[scope].set(key, JSON.stringify(value)) },
  claudePath: () => join(home, 'claude'), setClaudePath: () => {}, log: (text: string) => { log.push(text) }, logText: () => '', isDark: () => true, typography: () => ({ mono: '', size: 12 }),
  isWatched: () => true, saveAll: async () => {}, editorContext: () => ({ ref: { path: 'private.ts' }, reminder: 'SECRET SELECTION' }), findByName: async () => [],
  openExternal: () => {},
} as unknown as Platform

const until = async <T>(what: string, look: () => T | undefined | false | null): Promise<T> => {
  for (let i = 0; i < 400; i++) {
    const found = look()
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`${what} never came\n${log.join('\n')}`)
}
const state = () => panel.findLast((one) => one['type'] === 'remoteState') as Json
const freePort = (): Promise<number> => new Promise((resolve) => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address() as AddressInfo; server.close(() => resolve(port)) }) })

const startRelay = async (port: number) => {
  relay = spawn(process.execPath, [join(__dirname, '../../relay/dist/index.js')], { cwd: home, env: { PATH: process.env['PATH'], PORT: String(port), RELAY_STATIC_DIR: '', RELAY_LOG_LEVEL: 'silent' }, stdio: 'ignore' })
  for (let i = 0; i < 200; i++) { if (await fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false)) return; await new Promise((resolve) => setTimeout(resolve, 25)) }
  throw new Error('the relay did not come up')
}

const dial = (agent: unknown) => {
  const got = { messages: [] as Json[], inventory: undefined as Json | undefined, state: '', resyncs: 0, opened: undefined as Json | undefined }
  const link = new phone.Link(agent, {
    onMessage: (message: Json) => got.messages.push(message), onInventory: (one: Json) => { got.inventory = one }, onState: (one: string) => { got.state = one },
    onResync: () => { got.resyncs++ }, onProjectOpened: (one: Json) => { got.opened = one },
  })
  links.push(link)
  void link.connect()
  return { link, got }
}

const pairAnother = async (label: string) => {
  await hub.receive({ type: 'startPairing' })
  const code = await until('a code', () => state()['pairing']?.url as string)
  const [, agentId, secret, print] = new URL(code).hash.slice(1).split('.')
  const pairing = phone.pair(url, agentId, Buffer.from(secret!, 'base64url'), print, label)
  await until('the question', () => state()['pending'])
  return { pairing, code }
}

const newHub = () => new Hub(platform, [remote])

beforeAll(async () => {
  writeFileSync(join(home, 'claude'), CLAUDE)
  chmodSync(join(home, 'claude'), 0o755)
  process.env['CLAUDE_CONFIG_DIR'] = join(home, 'config')
  const port = await freePort()
  url = `ws://127.0.0.1:${port}`
  vi.stubGlobal('window', { setTimeout, clearTimeout, setInterval, clearInterval, location: { origin: `http://127.0.0.1:${port}`, search: '' } })
  vi.stubGlobal('document', { visibilityState: 'visible' })
  await startRelay(port)
  states.global.set('remoteRelay', JSON.stringify(url))
  phone = await import(/* @vite-ignore */ join(__dirname, '../../webview/src/mobile/link.ts'))
  hub = newHub()
  await hub.receive({ type: 'ready' } as never)
}, 30_000)

afterAll(() => {
  for (const link of links) link.close()
  hub?.dispose()
  relay?.kill()
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
})

let agent: any
let peer: ReturnType<typeof dial>
let key = ''
const all = () => peer.got.messages
const seen = (what: string, test: (one: Json) => unknown) => until(what, () => all().find(test))

it('is off until it is turned on', () => {
  expect(state()).toMatchObject({ enabled: false, state: 'idle', devices: [] })
  expect(secrets.size).toBe(0)
})

it('pairs with a phone once a person says yes', async () => {
  await hub.receive({ type: 'setRemoteEnabled', enabled: true })
  await until('the line', () => state()['state'] === 'connected')
  const { pairing } = await pairAnother('A phone')
  expect(state()['pending']).toMatchObject({ label: 'A phone' })
  expect(state()['devices']).toEqual([])
  await hub.receive({ type: 'approvePairing' })
  agent = await pairing
  expect(state()['devices']).toMatchObject([{ id: agent.deviceId, label: 'A phone' }])
  expect(secrets.size).toBe(2)
  // No key of any kind outside the keychain.
  const plain = JSON.stringify([...states.workspace, ...states.global, ...panel, ...log])
  for (const secret of secrets.values()) for (const part of secret.split(':').slice(0, 1)) expect(plain).not.toContain(part)
})

it('lists the conversations', async () => {
  peer = dial(agent)
  const inventory = await until('the list', () => peer.got.inventory)
  expect(inventory['projects']).toMatchObject([{ name: 'Project', sessions: [{ id: 'main', status: 'idle' }] }])
  expect(JSON.stringify(inventory)).not.toContain(home)
  key = inventory['projects'][0].key
  await seen('a language', (one) => one['type'] === 'locale')
})

it('opens one, takes a message and streams the answer', async () => {
  peer.link.watch(key, 'main', 0)
  await seen('the feed', (one) => one['type'] === 'restoreFinished')
  await peer.link.command(key, { type: 'prompt', id: 'm1', sessionId: 'main', text: 'hello', images: [], editor: true })
  await seen('a receipt', (one) => one['type'] === 'promptReceived' && one['id'] === 'm1')
  expect(await seen('the echo', (one) => one['type'] === 'promptEcho')).not.toHaveProperty('editor')
  await seen('the answer', (one) => one['event']?.message?.content?.[0]?.text === 'heard 5 with 0 more')
  // Sent again because the receipt was lost: said once.
  await peer.link.command(key, { type: 'prompt', id: 'm1', sessionId: 'main', text: 'hello', images: [] })
  await until('a second receipt', () => all().filter((one) => one['type'] === 'promptReceived' && one['id'] === 'm1').length >= 2)
  expect(panel.filter((one) => one['type'] === 'promptEcho')).toHaveLength(1)
})

it('answers a permission, and makes of "always" a "once"', async () => {
  await peer.link.command(key, { type: 'prompt', id: 'm2', sessionId: 'main', text: 'ask me', images: [] })
  const { id } = await seen('the question', (one) => one['type'] === 'permission')
  await until('the list to say so', () => peer.got.inventory?.['projects'][0].sessions[0].awaits === 'perm')
  await peer.link.command(key, { type: 'permissionDecision', sessionId: 'main', id, decision: 'always' })
  expect(await seen('the verdict', (one) => one['type'] === 'permissionResolved')).toMatchObject({ decision: 'once' })
  const verdict = await seen('the answer', (one) => String(one['event']?.message?.content?.[0]?.text).startsWith('verdict'))
  expect(verdict['event'].message.content[0].text).toContain('"behavior":"allow"')
  expect(verdict['event'].message.content[0].text).not.toContain('updatedPermissions')
})

it('approves a plan for edits, and no more than that', async () => {
  await peer.link.command(key, { type: 'prompt', id: 'm3', sessionId: 'main', text: 'plan it', images: [] })
  await until('the plan', () => peer.got.inventory?.['projects'][0].sessions[0].awaits === 'plan')
  await peer.link.command(key, { type: 'planDecision', sessionId: 'main', id: 'plan1', decision: 'approve' })
  expect((await seen('the mode', (one) => one['type'] === 'mode' && one['mode'] === 'acceptEdits'))).toMatchObject({ applied: true })
  await until('the end of it', () => peer.got.inventory?.['projects'][0].sessions[0].status === 'idle')
})

it('refuses what a phone may not ask for', async () => {
  const before = states.global.get('mode')
  await peer.link.command(key, { type: 'setMode', sessionId: 'main', mode: 'bypassPermissions' })
  await peer.link.command(key, { type: 'bash', sessionId: 'main', id: 'b', command: 'touch pwned' })
  await peer.link.command(key, { type: 'approvePairing' })
  await peer.link.command('another project', { type: 'prompt', sessionId: 'main', id: 'x', text: 'wrong door', images: [] })
  await peer.link.command(key, { type: 'history' })
  await seen('what came after', (one) => one['type'] === 'history')
  expect(log.join()).toContain('may not: setMode')
  expect(log.join()).toContain('may not: bash')
  expect(panel.some((one) => one['mode'] === 'bypassPermissions' || one['type'] === 'bashResult')).toBe(false)
  expect(JSON.stringify(panel)).not.toContain('wrong door')
  expect(states.global.get('mode')).toBe(before)
})

it('answers the one who asked', async () => {
  expect(panel.some((one) => one['type'] === 'history')).toBe(false)
  await peer.link.command(key, { type: 'sideQuestion', sessionId: 'main', id: 'q', question: 'well?', history: [] })
  expect(await seen('the answer', (one) => one['type'] === 'sideAnswer')).toMatchObject({ outcome: 'answered', text: 'aside answer' })
  expect(panel.some((one) => one['type'] === 'sideAnswer')).toBe(false)
  await peer.link.command(key, { type: 'setModel', sessionId: 'main', model: 'opus' })
  await until('the model', () => panel.some((one) => one['type'] === 'model' && one['model'] === 'opus'))
  expect(states.global.has('lastModel')).toBe(false)
  // The desk's question, after the phone's: not the phone's to hear.
  const heard = all().filter((one) => one['type'] === 'history').length
  await hub.receive({ type: 'history' } as never)
  expect(panel.some((one) => one['type'] === 'history')).toBe(true)
  expect(all().filter((one) => one['type'] === 'history')).toHaveLength(heard)
})

it('takes a message too big for one frame', async () => {
  await peer.link.command(key, { type: 'prompt', id: 'm4', sessionId: 'main', text: 'look', images: [{ mediaType: 'image/png', data: 'A'.repeat(900_000) }] })
  await seen('the answer', (one) => one['event']?.message?.content?.[0]?.text === 'heard 4 with 1 more')
})

it('opens a tab without taking the desk to it, and tells one phone nothing of what another reads', async () => {
  await peer.link.command(key, { type: 'newSession', sessionId: 'phone-tab', kind: 'main', title: 'from the phone' })
  await until('the tab', () => peer.got.inventory?.['projects'][0].sessions.length === 2)
  expect(JSON.parse(states.workspace.get('tabs') as string ?? '{"active":"main"}').active).toBe('main')
  const count = all().length
  await hub.receive({ type: 'prompt', id: 'm5', sessionId: 'phone-tab', text: 'elsewhere', images: [] } as never)
  await until('the answer', () => panel.some((one) => one['sessionId'] === 'phone-tab' && one['event']?.type === 'result'))
  expect(all().slice(count).some((one) => one['sessionId'] === 'phone-tab')).toBe(false)
})

it('gives nothing that the panel alone was given', () => {
  const types = new Set(all().map((one) => one['type']))
  for (const type of ['init', 'remoteState', 'drafts', 'pins', 'auth', 'closedTabs', 'editorContext']) expect([type, types.has(type)]).toEqual([type, false])
  expect(JSON.stringify(all())).not.toContain('SECRET SELECTION')
})

it('picks up where it was after the line is lost', async () => {
  const last = Math.max(...all().map((one) => one['seq'] ?? 0))
  peer.link.close()
  peer = dial(agent)
  await until('the list', () => peer.got.inventory)
  peer.link.watch(key, 'main', last)
  expect(await seen('the rest', (one) => one['type'] === 'restoreStarted')).toMatchObject({ from: last })
  await seen('the end', (one) => one['type'] === 'restoreFinished')
  expect(all().filter((one) => one['seq'])).toHaveLength(0)
})

it('knows the phone again after the window is opened anew', async () => {
  hub.dispose()
  panel.length = 0
  hub = newHub()
  await hub.receive({ type: 'ready' } as never)
  await until('the line', () => state()?.['state'] === 'connected')
  expect(state()['devices']).toMatchObject([{ id: agent.deviceId }])
  peer.link.close()
  peer = dial(agent)
  expect((await until('the list', () => peer.got.inventory))['projects'][0].key).toBe(key)
})

it('does not let in a phone that was refused, nor one with a spent code', async () => {
  const { pairing, code } = await pairAnother('A stranger')
  pairing.catch(() => {})
  await hub.receive({ type: 'refusePairing' })
  expect(state()).not.toHaveProperty('pending')
  const [, agentId, secret, print] = new URL(code).hash.slice(1).split('.')
  phone.pair(url, agentId, Buffer.from(secret!, 'base64url'), print, 'Again').catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(state()).not.toHaveProperty('pending')
  expect(state()['devices']).toHaveLength(1)
})

it('lets go of a revoked phone, for good', async () => {
  await hub.receive({ type: 'revokeDevice', deviceId: agent.deviceId })
  await until('the goodbye', () => peer.got.state === 'revoked')
  expect(state()['devices']).toEqual([])
  expect([...secrets.keys()].filter((name) => name.includes('device'))).toEqual([])
  const back = dial(agent)
  await until('the same again', () => back.got.state === 'revoked')
  expect(back.got.inventory).toBeUndefined()
})

it('goes off the line when it is turned off', async () => {
  await hub.receive({ type: 'setRemoteEnabled', enabled: false })
  expect(state()).toMatchObject({ enabled: false, state: 'idle' })
  expect(JSON.parse(states.workspace.get('remote') as string).enabled).toBe(false)
})
