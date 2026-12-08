import { DeepgramStream, type Place, type VoiceError } from './deepgram'
import { SAMPLE_RATE, type Microphone, type MicProblem, type Recorder } from './recorder'

const MAX_MS = 120_000
const LEVEL_MS = 100

export type Phase = 'idle' | 'listening' | 'finishing'
export type Mode = 'push' | 'hold'

export interface Desk {
  microphone: Microphone
  place: Place
  settings(): { enabled: boolean; language: string; device: string; trainingOptOut: boolean }
  key(): Promise<string>
  state(state: { phase: Phase; mode: Mode; level: number; error: VoiceError | '' }): void
  text(text: string, final: boolean): void
  problem(problem: MicProblem): void
}

/** 0..100 out of one chunk, against a quarter of the range: speech sits far below the whole of it. */
export const levelOf = (chunk: Uint8Array): number => {
  const samples = Math.floor(chunk.byteLength / 2)
  if (!samples) return 0
  const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  let sum = 0
  for (let i = 0; i < samples; i++) sum += view.getInt16(i * 2, true) ** 2
  return Math.min(100, Math.round((Math.sqrt(sum / samples) / (32767 / 4)) * 100))
}

/** One dictation at a time. Nothing heard is kept: a chunk goes to the socket and is forgotten. */
export class Dictation {
  private phase: Phase = 'idle'
  private mode: Mode = 'push'
  /** Between the press and the key: stopped or cancelled here, nothing begins. */
  private starting: symbol | undefined
  private recorder: Recorder | undefined
  private stream: DeepgramStream | undefined
  private ceiling: NodeJS.Timeout | undefined

  constructor(private readonly desk: Desk) {}

  async start(mode: Mode): Promise<void> {
    if (this.phase !== 'idle' || this.starting) return
    if (!this.desk.settings().enabled) return this.publish('off')
    const run = (this.starting = Symbol())
    const key = await this.desk.key().catch(() => '')
    if (this.starting !== run) return
    this.starting = undefined
    if (!key) return this.publish('no-key')

    const { language, device, trainingOptOut, enabled } = this.desk.settings()
    if (!enabled) return
    this.mode = mode
    this.phase = 'listening'
    let levelAt = 0
    // Everything below belongs to this run alone: what a thrown away one still has to say is nobody's.
    const own = <T extends unknown[]>(work: (...args: T) => void) => (...args: T): void => { if (this.stream === stream) work(...args) }
    const stream: DeepgramStream = new DeepgramStream({ key, language, trainingOptOut, sampleRate: SAMPLE_RATE, place: this.desk.place }, {
      interim: (text) => own(() => this.desk.text(text, false))(),
      final: (text) => own(() => this.desk.text(text, true))(),
      error: (reason) => own(() => this.end(reason))(),
      done: () => own(() => this.end(''))(),
    })
    this.stream = stream
    let opened = false
    this.recorder = this.desk.microphone.record(device, {
      audio: own((chunk) => {
        // Not before there is sound: the person may be looking at the system's question about the microphone.
        if (!opened) { opened = true; stream.start() }
        stream.push(chunk)
        if (this.phase !== 'listening' || Date.now() - levelAt < LEVEL_MS) return
        levelAt = Date.now()
        this.publish('', levelOf(chunk))
      }),
      failed: own((problem) => { this.desk.problem(problem); this.end('mic') }),
    })
    this.ceiling = setTimeout(() => this.stop(), MAX_MS)
    this.publish()
  }

  /** The speech is over; the last words are still coming. */
  stop(): void {
    this.starting = undefined
    if (this.phase !== 'listening') return
    this.release()
    this.phase = 'finishing'
    this.publish()
    this.stream?.finish()
  }

  /** The words are not wanted. */
  cancel(): void {
    this.starting = undefined
    if (this.phase !== 'idle') this.end('', true)
  }

  private release(): void {
    clearTimeout(this.ceiling)
    this.recorder?.stop()
    this.recorder = undefined
  }

  private end(error: VoiceError | '', dropped = error !== ''): void {
    this.release()
    const { stream } = this
    this.stream = undefined
    stream?.abort()
    this.phase = 'idle'
    if (dropped) this.desk.text('', false)
    this.publish(error)
    this.mode = 'push'
  }

  /** What the panel is told now, and again when its page is loaded anew. */
  publish(error: VoiceError | '' = '', level = 0): void {
    this.desk.state({ phase: this.phase, mode: this.mode, level, error })
  }
}
