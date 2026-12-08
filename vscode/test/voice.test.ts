import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HubAccess } from '../src/feature'
import { listenUrl } from '../src/voice/deepgram'
import { levelOf } from '../src/voice/dictation'
import { makeVoice } from '../src/voice/index'
import { dshowDevices, programs, startRecorder, type RecorderEvents } from '../src/voice/recorder'

// No microphone and no Deepgram in here: a recorder that is a script, and a server on this machine.

class FakeDeepgram {
  readonly received: { opcode: number; data: Buffer }[] = []
  readonly handshakes: { url: string; protocol: string }[] = []
  status = 200
  refuse = false
  hold: (() => void)[] | undefined
  private readonly sockets: Socket[] = []
  private readonly server: Server = createServer((request, response) => {
    const auth = request.headers.authorization
    const bad = auth !== 'Token good-key-1234'
    response.writeHead(bad ? 401 : this.status, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(request.url === '/v1/projects' ? { projects: [{ project_id: 'p' }] }
      : request.url === '/v1/auth/grant' ? { access_token: 'temp', expires_in: 60 }
      : { balances: [{ amount: 150, units: 'usd' }, { amount: 50.5, units: 'usd' }, { amount: 3, units: 'hour' }] }))
  })
  port = 0

  async listen(): Promise<void> {
    this.server.on('upgrade', (request, socket: Socket) => {
      this.sockets.push(socket)
      socket.on('error', () => {})
      const protocol = String(request.headers['sec-websocket-protocol'])
      this.handshakes.push({ url: request.url ?? '', protocol })
      if (this.refuse || protocol.split(', ')[1] !== 'good-key-1234') return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
      const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      const open = () => socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: token\r\n\r\n`)
      if (this.hold) this.hold.push(open)
      else open()
      let rest = Buffer.alloc(0)
      socket.on('data', (data) => {
        rest = Buffer.concat([rest, data as Buffer])
        for (;;) {
          if (rest.length < 6) return
          let size = rest[1]! & 127, at = 2
          if (size === 126) { size = rest.readUInt16BE(2); at = 4 }
          if (rest.length < at + 4 + size) return
          const mask = rest.subarray(at, at + 4)
          const body = Buffer.from(rest.subarray(at + 4, at + 4 + size).map((byte, i) => byte ^ mask[i % 4]!))
          this.received.push({ opcode: rest[0]! & 15, data: body })
          rest = rest.subarray(at + 4 + size)
        }
      })
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.port = (this.server.address() as { port: number }).port
  }

  say(text: string, final: boolean): void {
    const body = Buffer.from(JSON.stringify({ type: 'Results', is_final: final, channel: { alternatives: [{ transcript: text }] } }))
    this.sockets.at(-1)!.write(Buffer.concat([Buffer.from(body.length < 126 ? [0x81, body.length] : [0x81, 126, body.length >> 8, body.length & 255]), body]))
  }
  get texts(): string[] { return this.received.filter((one) => one.opcode === 1).map((one) => JSON.parse(one.data.toString()).type) }
  get audio(): Buffer { return Buffer.concat(this.received.filter((one) => one.opcode === 2).map((one) => one.data)) }
  drop(): void { this.sockets.at(-1)?.destroy() }
  close(): void { for (const socket of this.sockets) socket.destroy(); this.server.close() }
}

let deepgram: FakeDeepgram
const setUp = (key = 'good-key-1234', enabled = true) => {
  const sent: any[] = [], logs: string[] = [], warned: string[] = []
  const state = new Map<string, unknown>([['voice.enabled', enabled]])
  const secrets = new Map<string, string>(key ? [['deepgram', key]] : [])
  const mic = { on: undefined as RecorderEvents | undefined, starts: 0, live: false }
  let keys = 0
  const hub = {
    at: {
      soundsDir: '/nowhere/sounds', getState: (_: string, name: string) => state.get(name), setState: (_: string, name: string, value: unknown) => state.set(name, value),
      secrets: { get: async (name: string) => secrets.get(name), set: async (name: string, value?: string) => void (value ? secrets.set(name, value) : secrets.delete(name)) },
      log: (text: string) => logs.push(text), warn: async (text: string) => { warned.push(text); return false }, openKeybindings: () => { keys++ }, openExternal: () => {},
    },
    send: (message: any) => sent.push(message),
  } as unknown as HubAccess
  const feature = makeVoice(hub, {
    devices: async () => [{ id: 'd', label: 'D' }],
    record: (_, on) => { mic.on = on; mic.starts++; mic.live = true; return { stop: () => { mic.live = false } } },
  }, { socket: `ws://127.0.0.1:${deepgram.port}/v1/listen`, api: `http://127.0.0.1:${deepgram.port}/v1` })
  return {
    feature, sent, logs, warned, mic, secrets, state, keys: () => keys,
    last: (type: string) => sent.filter((one) => one.type === type).at(-1),
    until: (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 }),
  }
}
const chunk = Buffer.from(new Int16Array(800).fill(4000).buffer)

beforeEach(async () => { deepgram = new FakeDeepgram(); await deepgram.listen() })
afterEach(() => deepgram.close())

describe('a dictation', () => {
  it('goes from the microphone to the field', async () => {
    const { feature, sent, mic, last, until } = setUp()
    await feature.handle({ type: 'voiceStart', mode: 'hold' })
    expect(last('voiceState')).toMatchObject({ phase: 'listening', mode: 'hold' })
    expect(deepgram.handshakes).toHaveLength(0)
    mic.on!.audio(chunk)
    mic.on!.audio(chunk)
    await until(() => expect(deepgram.audio.length).toBe(chunk.length * 2))
    expect(deepgram.handshakes).toEqual([{ url: '/v1/listen?model=nova-3&language=en&encoding=linear16&sample_rate=16000&channels=1&smart_format=true&interim_results=true', protocol: 'token, good-key-1234' }])
    expect(sent.some((one) => one.type === 'voiceState' && one.level > 0)).toBe(true)
    deepgram.say('hel', false)
    await until(() => expect(last('voiceText')).toEqual({ type: 'voiceText', text: 'hel', final: false }))
    await feature.handle({ type: 'voiceStop' })
    expect(mic.live).toBe(false)
    expect(last('voiceState').phase).toBe('finishing')
    await until(() => expect(deepgram.texts).toContain('Finalize'))
    deepgram.say('Hello.', true)
    await until(() => expect(last('voiceState')).toMatchObject({ phase: 'idle', error: '' }))
    expect(sent.filter((one) => one.type === 'voiceText' && one.final).map((one) => one.text)).toEqual(['Hello.'])
    await until(() => expect(deepgram.texts).toContain('CloseStream'))
  })

  it('asks for the tail of a tap shorter than the handshake', async () => {
    const { feature, mic, last, until } = setUp()
    deepgram.hold = []
    await feature.handle({ type: 'voiceStart', mode: 'push' })
    mic.on!.audio(chunk)
    await feature.handle({ type: 'voiceStop' })
    await until(() => expect(deepgram.hold).toHaveLength(1))
    deepgram.hold[0]!()
    await until(() => expect(deepgram.texts).toContain('Finalize'))
    expect(deepgram.audio.length).toBe(chunk.length)
    await until(() => expect(last('voiceState')).toMatchObject({ phase: 'idle', error: '' }))
  })

  it('that heard nothing ends at once, without Deepgram', async () => {
    const { feature, last } = setUp()
    await feature.handle({ type: 'voiceStart', mode: 'push' })
    await feature.handle({ type: 'voiceStop' })
    expect(last('voiceState')).toMatchObject({ phase: 'idle', error: '' })
    expect(deepgram.handshakes).toHaveLength(0)
  })

  it('never begins without a key, or switched off, or given up before the key came', async () => {
    const none = setUp('')
    await none.feature.handle({ type: 'voiceStart', mode: 'hold' })
    expect(none.last('voiceState')).toMatchObject({ phase: 'idle', error: 'no-key' })
    const off = setUp('good-key-1234', false)
    await off.feature.handle({ type: 'voiceStart', mode: 'hold' })
    expect(off.last('voiceState')).toMatchObject({ phase: 'idle', error: 'off' })
    const early = setUp()
    const starting = early.feature.handle({ type: 'voiceStart', mode: 'hold' })
    await early.feature.handle({ type: 'voiceCancel' })
    await starting
    expect([none.mic.starts, off.mic.starts, early.mic.starts]).toEqual([0, 0, 0])
  })

  it('thrown away says nothing more, and lets the microphone go', async () => {
    const { feature, sent, mic, last, until } = setUp()
    await feature.handle({ type: 'voiceStart', mode: 'hold' })
    mic.on!.audio(chunk)
    await until(() => expect(deepgram.audio.length).toBeGreaterThan(0))
    feature.dispose()
    expect(mic.live).toBe(false)
    expect(last('voiceState')).toMatchObject({ phase: 'idle', error: '' })
    const before = sent.length
    deepgram.say('late', true)
    mic.on!.audio(chunk)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(sent.length).toBe(before)
  })

  it('tells a refused key from a dead network, and keeps the key out of the log', async () => {
    const bad = setUp('bad-key')
    await bad.feature.handle({ type: 'voiceStart', mode: 'hold' })
    bad.mic.on!.audio(chunk)
    await bad.until(() => expect(bad.last('voiceState')).toMatchObject({ phase: 'idle', error: 'key' }))
    expect(bad.mic.live).toBe(false)

    const odd = setUp('a key, with spaces')
    await odd.feature.handle({ type: 'voiceStart', mode: 'hold' })
    odd.mic.on!.audio(chunk)
    await odd.until(() => expect(odd.last('voiceState')).toMatchObject({ phase: 'idle', error: 'key' }))

    const cut = setUp()
    await cut.feature.handle({ type: 'voiceStart', mode: 'hold' })
    cut.mic.on!.audio(chunk)
    await cut.until(() => expect(deepgram.audio.length).toBeGreaterThan(0))
    deepgram.drop()
    await cut.until(() => expect(['deepgram', 'network']).toContain(cut.last('voiceState').error))
    deepgram.close()
    const gone = setUp()
    await gone.feature.handle({ type: 'voiceStart', mode: 'hold' })
    gone.mic.on!.audio(chunk)
    await gone.until(() => expect(gone.last('voiceState')).toMatchObject({ phase: 'idle', error: 'network' }))
    for (const one of [bad, odd, cut, gone]) expect(one.logs.join() + JSON.stringify(one.sent)).not.toMatch(/bad-key|with spaces|good-key/)
  })

  it('says it when the microphone is not allowed', async () => {
    const { feature, mic, last, warned } = setUp()
    await feature.handle({ type: 'voiceStart', mode: 'hold' })
    mic.on!.failed('denied')
    expect(last('voiceState')).toMatchObject({ phase: 'idle', error: 'mic' })
    expect(warned[0]).toContain('Privacy')
  })
})

describe('the settings', () => {
  it('go out whole, with only the tail of the key', async () => {
    const { feature, last, secrets, sent, until } = setUp('')
    await feature.handle({ type: 'voiceKey', key: ' good-key-1234 ' })
    expect(secrets.get('deepgram')).toBe('good-key-1234')
    await until(() => expect(last('voiceBalanceIs')).toEqual({ type: 'voiceBalanceIs', state: 'ok', amount: 200.5, units: 'usd' }))
    await feature.handle({ type: 'voiceLanguage', language: 'de' })
    await feature.handle({ type: 'voiceTrainingOptOut', optOut: true })
    expect(last('voiceConfig')).toMatchObject({ enabled: true, language: 'de', trainingOptOut: true, keyHint: '…1234', devices: [{ id: 'd' }] })
    expect(last('voiceConfig').languages.length).toBeGreaterThan(60)
    await feature.handle({ type: 'voiceLanguage', language: 'klingon' })
    expect(last('voiceConfig').language).toBe('en')
    await feature.handle({ type: 'voiceKey', key: '' })
    expect(secrets.size).toBe(0)
    expect(last('voiceBalanceIs').state).toBe('none')
    expect(JSON.stringify(sent)).not.toContain('good-key')
  })

  it('leave the hotkeys to the editor, and the panel not waiting', async () => {
    const { feature, last, keys } = setUp()
    await feature.handle({ type: 'voiceCaptureHotkey', slot: 'hold' })
    expect(last('voiceCapture')).toEqual({ type: 'voiceCapture', slot: 'hold', problem: 'cancelled' })
    expect(keys()).toBe(1)
  })

  it('give a phone a token and never the key', async () => {
    const { feature, last, state } = setUp()
    await feature.handle({ type: 'voiceToken', id: '1' })
    expect(last('voiceGrant')).toEqual({ type: 'voiceGrant', id: '1', token: 'temp', expiresIn: 60, language: 'en', model: 'nova-3', trainingOptOut: false })
    deepgram.status = 403
    await feature.handle({ type: 'voiceToken', id: '2' })
    expect(last('voiceGrant')).toEqual({ type: 'voiceGrant', id: '2', error: 'grant' })
    state.set('voice.enabled', false)
    await feature.handle({ type: 'voiceToken', id: '3' })
    expect(last('voiceGrant').error).toBe('off')
  })

  it('leave every other message alone', () => {
    expect(setUp().feature.handle({ type: 'history' })).toBe(false)
  })
})

describe('the recorder', () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const node = (script: string) => ({ command: process.execPath, args: ['-e', script] })

  it('passes over what is not there, keeps samples whole, and dies when told', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'voice-')), 'pid')
    const chunks: Uint8Array[] = []
    const recorder = startRecorder(() => [
      { command: '/no/such/recorder', args: [] }, node('process.exit(1)'),
      node(`process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => process.stdout.write(Buffer.from([1,2,3])), 20)`),
    ], { audio: (data) => chunks.push(data), failed: () => { throw new Error('failed') } })
    await vi.waitFor(() => expect(chunks.length).toBeGreaterThan(3), { timeout: 5000 })
    expect(chunks.every((one) => one.byteLength % 2 === 0)).toBe(true)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    recorder.stop()
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 3000 })
  })

  it('says whether there was nothing to record with', async () => {
    const of = (all: { command: string; args: string[] }[]) => new Promise((resolve) => startRecorder(() => all, { audio: () => {}, failed: resolve }))
    expect(await of([{ command: '/no/such/recorder', args: [] }])).toBe('none')
    expect(await of([node('process.exit(3)')])).toBe('failed')
    expect(await of([])).toBe('none')
  })

  it('tries the helper first and ffmpeg after', () => {
    expect(programs('darwin', '/h', 'id').map((one) => one.command)).toEqual(['/h', 'ffmpeg'])
    expect(programs('linux', undefined, '').map((one) => one.command)).toEqual(['ffmpeg', 'ffmpeg', 'arecord', 'parecord'])
    expect(programs('win32', undefined, '')).toEqual([])
    expect(dshowDevices('[dshow] "Cam" (video)\n[dshow] "Mic (USB)" (audio)\n  Alternative name "@x"')).toEqual(['Mic (USB)'])
  })

  const helper = join(import.meta.dirname, '../media/bin/microphone')
  it.skipIf(!existsSync(helper))('of macOS ends when its stdin does', async () => {
    const child = spawn(helper, ['--dry-run'], { stdio: ['pipe', 'ignore', 'ignore'] })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(child.exitCode).toBeNull()
    child.stdin.end()
    expect(await new Promise((resolve) => child.on('exit', resolve))).toBe(0)
  })
})

it('measures a level and spells the address like the plugin', () => {
  expect(levelOf(chunk)).toBe(49)
  expect(listenUrl('wss://x', 'ru', 16000, true)).toContain('&mip_opt_out=true')
})
