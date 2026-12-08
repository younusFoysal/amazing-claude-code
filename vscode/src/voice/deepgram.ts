/*
 * The conversation with Deepgram: the query, the answers and the timings of DeepgramStream.kt, and of
 * webview/src/mobile/dictation.ts - a change to one is a change to all three. The key goes to Deepgram and
 * nowhere else, the log included.
 */

export type VoiceError = 'no-key' | 'off' | 'mic' | 'key' | 'network' | 'deepgram' | 'grant'

export const MODEL = 'nova-3'
/** Where Deepgram is; the tests put a server of their own here. */
export interface Place { socket: string; api: string }
export const DEEPGRAM: Place = { socket: 'wss://api.deepgram.com/v1/listen', api: 'https://api.deepgram.com/v1' }

const OPEN_TIMEOUT_MS = 4_000
const FINAL_TIMEOUT_MS = 1_500
const FINALIZE_QUIET_MS = 150
const QUEUE_LIMIT_BYTES = 200_000

export const listenUrl = (socket: string, language: string, sampleRate: number, trainingOptOut: boolean): string =>
  `${socket}?model=${MODEL}&language=${language}&encoding=linear16&sample_rate=${sampleRate}&channels=1&smart_format=true&interim_results=true`
  // Only when asked for: any value but `true` fails the handshake.
  + (trainingOptOut ? '&mip_opt_out=true' : '')

export interface StreamEvents {
  interim(text: string): void
  final(text: string): void
  error(reason: VoiceError): void
  /** Nothing more is coming; told once, however it ended. */
  done(): void
}

export class DeepgramStream {
  private socket: WebSocket | undefined
  private open = false
  private dead = false
  private finishing = false
  private broken = false
  private told = false
  private heard = false
  private queued: Uint8Array[] = []
  private queuedBytes = 0
  private readonly timers: NodeJS.Timeout[] = []
  private quiet: NodeJS.Timeout | undefined

  constructor(private readonly options: { key: string; language: string; sampleRate: number; trainingOptOut: boolean; place: Place }, private readonly on: StreamEvents) {}

  start(): void {
    const { key, language, sampleRate, trainingOptOut, place } = this.options
    let socket: WebSocket
    try {
      // This WebSocket sets no headers, and Deepgram takes the key as a subprotocol too.
      socket = new WebSocket(listenUrl(place.socket, language, sampleRate, trainingOptOut), ['token', key])
    } catch {
      // A key no subprotocol can spell is no key of Deepgram's. The words of the error may hold it: not logged.
      return this.die('key')
    }
    this.socket = socket
    socket.binaryType = 'arraybuffer'
    this.timers.push(setTimeout(() => { if (!this.open) this.die('network') }, OPEN_TIMEOUT_MS))
    socket.addEventListener('open', () => {
      if (this.dead) return socket.close()
      this.open = true
      for (const chunk of this.queued) socket.send(chunk as Uint8Array<ArrayBuffer>)
      this.queued = []
      // The speech was over before the handshake was: an ordinary tap of a key.
      if (this.finishing) this.askForTail()
    })
    socket.addEventListener('message', ({ data }) => { if (typeof data === 'string') this.answer(data) })
    socket.addEventListener('error', () => void this.broke())
    socket.addEventListener('close', () => {
      if (!this.open) return void this.broke()
      if (this.finishing) this.close()
      else this.die('deepgram')
    })
  }

  push(audio: Uint8Array): void {
    if (this.dead || this.finishing) return
    this.heard = true
    if (this.open) return this.socket!.send(audio as Uint8Array<ArrayBuffer>)
    if (this.queuedBytes + audio.byteLength > QUEUE_LIMIT_BYTES) return
    this.queued.push(audio)
    this.queuedBytes += audio.byteLength
  }

  /** The speech is over: the tail is waited for, unless nothing was said at all. */
  finish(): void {
    if (this.dead || this.finishing) return
    this.finishing = true
    if (!this.heard) return this.close()
    if (this.open) this.askForTail()
  }

  /** Thrown away: nobody is waiting for the words. */
  abort(): void {
    this.dead = true
    this.socket?.close()
    this.finished()
  }

  private askForTail(): void {
    this.socket!.send('{"type":"Finalize"}')
    this.timers.push(setTimeout(() => this.close(), FINAL_TIMEOUT_MS))
  }

  private close(): void {
    if (this.dead) return
    this.dead = true
    if (this.open && this.socket!.readyState === WebSocket.OPEN) this.socket!.send('{"type":"CloseStream"}')
    this.socket?.close()
    this.finished()
  }

  private die(reason: VoiceError): void {
    if (this.dead) return
    this.dead = true
    this.socket?.close()
    this.on.error(reason)
    this.finished()
  }

  /** A refused handshake does not say why here, so the key itself is asked about. */
  private async broke(): Promise<void> {
    if (this.dead || this.broken) return
    if (this.open) return this.die('network')
    this.broken = true
    this.timers.push(setTimeout(() => this.die('network'), OPEN_TIMEOUT_MS))
    const reply = await ask(`${this.options.place.api}/projects`, this.options.key)
    this.die(reply.status === 401 || reply.status === 403 ? 'key' : 'network')
  }

  private finished(): void {
    for (const timer of this.timers) clearTimeout(timer)
    clearTimeout(this.quiet)
    this.queued = []
    if (this.told) return
    this.told = true
    this.on.done()
  }

  private answer(data: string): void {
    if (this.dead) return
    let payload: any
    try { payload = JSON.parse(data) } catch { return }
    if (payload?.type === 'Error') return this.die('deepgram')
    if (payload?.type !== 'Results') return
    const transcript = String(payload.channel?.alternatives?.[0]?.transcript ?? '')
    if (payload.is_final !== true) return this.on.interim(transcript)
    // A final piece may be empty, and the grey tail it stands for goes all the same.
    this.on.interim('')
    if (transcript.trim()) this.on.final(transcript)
    if (!this.finishing) return
    clearTimeout(this.quiet)
    this.quiet = setTimeout(() => this.close(), FINALIZE_QUIET_MS)
  }
}

// --- The account behind the key -----------------------------------------------

interface Reply { status: number; body: any }

/** Status 0: no answer at all. */
const ask = async (url: string, key: string, post?: unknown): Promise<Reply> => {
  try {
    const response = await fetch(url, {
      method: post ? 'POST' : 'GET', signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Token ${key}`, Accept: 'application/json', ...(post ? { 'Content-Type': 'application/json' } : {}) },
      ...(post ? { body: JSON.stringify(post) } : {}),
    })
    return { status: response.status, body: await response.json().catch(() => undefined) }
  } catch { return { status: 0, body: undefined } }
}
const refused = ({ status }: Reply): boolean => status === 401 || status === 403

export type Balance = { state: 'ok'; amount: number; units: string } | { state: 'noAccess' | 'rejected' | 'failed' }

/** A member's key transcribes and may not see the money: that is `noAccess`, not a failure. */
export const balanceOf = async (key: string, place: Place): Promise<Balance> => {
  const projects = await ask(`${place.api}/projects`, key)
  if (refused(projects)) return { state: 'rejected' }
  if (projects.status !== 200) return { state: 'failed' }
  const id = projects.body?.projects?.[0]?.project_id
  if (!id) return { state: 'noAccess' }
  const reply = await ask(`${place.api}/projects/${encodeURIComponent(id)}/balances`, key)
  if (refused(reply)) return { state: 'noAccess' }
  if (reply.status !== 200) return { state: 'failed' }
  const rows: any[] = Array.isArray(reply.body?.balances) ? reply.body.balances : []
  if (!rows.length) return { state: 'noAccess' }
  const units = String(rows.find((row) => row?.units)?.units ?? 'usd')
  // Several balances may stand at once, and only those in the same units are one sum.
  return { state: 'ok', units, amount: rows.filter((row) => (row?.units ?? units) === units).reduce((sum, row) => sum + (Number(row?.amount) || 0), 0) }
}

const GRANT_SECONDS = 60

/** A token for a phone, which must never hold the key: a minute long, for transcription only. */
export const grant = async (key: string, place: Place): Promise<{ token: string; expiresIn: number } | { error: VoiceError }> => {
  const reply = await ask(`${place.api}/auth/grant`, key, { ttl_seconds: GRANT_SECONDS })
  if (reply.status === 401) return { error: 'key' }
  // The key works at the desk and has no right to hand out tokens: not the same as a refused one.
  if (reply.status === 403) return { error: 'grant' }
  const token = reply.body?.access_token
  return reply.status === 200 && typeof token === 'string' ? { token, expiresIn: Number(reply.body.expires_in) || GRANT_SECONDS } : { error: 'network' }
}
