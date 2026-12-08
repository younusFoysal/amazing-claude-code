import { buildFrame, encodeAddress, MAX_FRAME_BYTES, parseFrame, SEALED, type Envelope } from './wire'
import type { RemoteOutbox } from './outbox'

export type LinkState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'relay_down' | 'refused'
type Failure = 'network' | 'relay' | 'fatal' | 'displaced'

const NETWORK_CEILING_MS = 60_000
const RELAY_CEILING_MS = 300_000
const DISPLACED = 4009
const DISPLACED_LIMIT = 5
const DISPLACED_PAUSE_MS = 5000

export const classify = (code: number): Failure =>
  code === DISPLACED ? 'displaced' : code === 4001 || code === 4002 ? 'fatal' : code === 1013 ? 'relay' : 'network'

/** How long to wait before the next try. Nothing: only a person can move this on. */
export class Backoff {
  attempts = 0
  private displacements = 0

  constructor(private readonly random: () => number = Math.random) {}

  next(failure: Failure): number | undefined {
    if (failure === 'fatal') return undefined
    if (failure === 'displaced') return ++this.displacements > DISPLACED_LIMIT ? undefined : this.jittered(DISPLACED_PAUSE_MS)
    this.attempts++
    return this.jittered(Math.min(1000 * 2 ** Math.min(this.attempts - 1, 8), failure === 'relay' ? RELAY_CEILING_MS : NETWORK_CEILING_MS))
  }

  succeeded(): void { this.attempts = 0 }
  /** Not at the moment a line opens: one about to be displaced looks healthy for its first seconds. */
  heldOn(): void { this.displacements = 0 }

  private jittered(ideal: number): number { return Math.round(ideal * (0.75 + this.random() * 0.5)) }
}

/** wss:// anywhere, ws:// on this machine alone. The host is parsed: ws://localhost.example.com is somebody else's. */
export const isSecure = (url: string): boolean => {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'wss:' || (protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname))
  } catch { return false }
}

const CONNECT_TIMEOUT_MS = 15_000
const BEAT_MS = 20_000
const SILENCE_MS = 45_000
const STEADY_MS = 60_000
/** Past this many tries in a row it is no longer a tunnel, and a person deserves the other words. */
const UNREACHABLE_AFTER = 4
/** The relay closes a line for good over 6000 frames a minute. */
const FRAMES_PER_MINUTE = 5400
const MAX_BUFFERED = 1024 * 1024

export interface LinkEvents {
  frame(envelope: Envelope): void
  state(state: LinkState): void
  /** The line is back after it was lost: what was on its way then may not have arrived. */
  reopened(): void
  resync(deviceId: string): Buffer | undefined
  log(text: string): void
}

/** The one line out to the relay. Outgoing, because nothing from outside reaches an editor behind a router. */
export class RelayLink {
  state: LinkState = 'idle'
  private socket: WebSocket | undefined
  private running = false
  private opened = false
  private lastHeard = 0
  private connectedAt = 0
  private minute = 0
  private sentThisMinute = 0
  private readonly backoff = new Backoff()
  private beat: NodeJS.Timeout | undefined
  private retryTimer: NodeJS.Timeout | undefined
  private connectTimer: NodeJS.Timeout | undefined
  private flushTimer: NodeJS.Timeout | undefined

  constructor(private readonly address: Buffer, private readonly url: string, private readonly outbox: RemoteOutbox, private readonly events: LinkEvents) {}

  start(): void {
    if (this.running) return
    if (!isSecure(this.url)) {
      this.events.log('the relay address must be wss:// (or ws:// on localhost)')
      return this.move('refused')
    }
    this.running = true
    this.beat = setInterval(() => this.knock(), BEAT_MS)
    this.connect()
  }

  stop(): void {
    this.running = false
    clearInterval(this.beat)
    clearTimeout(this.retryTimer)
    clearTimeout(this.flushTimer)
    this.drop()
    this.move('idle')
  }

  private drop(): void {
    clearTimeout(this.connectTimer)
    const socket = this.socket
    this.socket = undefined
    if (!socket) return
    socket.onopen = socket.onmessage = socket.onclose = null
    // A socket closed before it opened reports that as an error, and nobody is listening any more.
    socket.onerror = () => {}
    try { socket.close() } catch { /* already gone */ }
  }

  private connect(): void {
    if (!this.running) return
    if (this.state !== 'reconnecting' && this.state !== 'relay_down') this.move('connecting')
    let socket: WebSocket
    try {
      socket = new WebSocket(`${this.url.replace(/\/+$/, '')}/v1/agent?id=${encodeAddress(this.address)}`)
    } catch (error) {
      this.events.log(`the relay would not connect: ${(error as Error).message}`)
      return this.retry('network')
    }
    socket.binaryType = 'arraybuffer'
    this.socket = socket
    this.connectTimer = setTimeout(() => { this.drop(); this.retry('network') }, CONNECT_TIMEOUT_MS)
    socket.onopen = () => {
      clearTimeout(this.connectTimer)
      this.lastHeard = this.connectedAt = Date.now()
      this.backoff.succeeded()
      const again = this.opened
      this.opened = true
      this.move('connected')
      if (again) this.events.reopened()
      this.flush()
    }
    socket.onmessage = ({ data }) => this.receive(data)
    socket.onerror = () => {}
    socket.onclose = ({ code }) => {
      if (this.socket !== socket) return
      this.drop()
      this.retry(classify(code))
    }
  }

  private receive(data: unknown): void {
    this.lastHeard = Date.now()
    if (!(data instanceof ArrayBuffer) || data.byteLength > MAX_FRAME_BYTES) return
    let envelope: Envelope
    // The reason and never the frame: the bytes are not ours to write down.
    try { envelope = parseFrame(Buffer.from(data)) } catch (error) { return this.events.log(`a frame from the relay was not read: ${(error as Error).message}`) }
    if (envelope.from.equals(this.address)) return
    this.events.frame(envelope)
  }

  /**
   * Whether the line is alive. A WebSocket of this kind cannot ping, so it writes to itself: the relay routes a
   * frame by its address, and one addressed to the sender comes straight back.
   */
  private knock(): void {
    const { socket } = this
    if (socket?.readyState !== WebSocket.OPEN) return
    const now = Date.now()
    if (now - this.connectedAt > STEADY_MS) this.backoff.heldOn()
    if (now - this.lastHeard >= SILENCE_MS) {
      this.events.log('the relay has been silent for too long')
      this.drop()
      return this.retry('network')
    }
    socket.send(buildFrame(SEALED, this.address, this.address, 0n, Buffer.alloc(0)) as Uint8Array<ArrayBuffer>)
  }

  private retry(failure: Failure): void {
    if (!this.running) return
    const pause = this.backoff.next(failure)
    if (pause === undefined) {
      this.stop()
      return this.move('refused')
    }
    this.move(failure === 'relay' || this.backoff.attempts >= UNREACHABLE_AFTER ? 'relay_down' : 'reconnecting')
    clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => this.connect(), pause)
  }

  flush(): void {
    const { socket } = this
    if (socket?.readyState !== WebSocket.OPEN || this.flushTimer) return
    const minute = Math.floor(Date.now() / 60_000)
    if (minute !== this.minute) { this.minute = minute; this.sentThisMinute = 0 }
    for (;;) {
      if (socket.bufferedAmount > MAX_BUFFERED || this.sentThisMinute >= FRAMES_PER_MINUTE) {
        this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flush() }, 100)
        return
      }
      const frame = this.outbox.next((deviceId) => this.events.resync(deviceId))
      if (!frame) return
      if (frame.length > MAX_FRAME_BYTES) continue
      this.sentThisMinute++
      socket.send(frame as Uint8Array<ArrayBuffer>)
    }
  }

  private move(next: LinkState): void {
    if (this.state === next) return
    this.state = next
    this.events.state(next)
  }
}
