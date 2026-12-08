import { buildFrame, SEALED, type Envelope } from './wire'
import { seal, unseal, type SessionKeys } from './crypto'

const WINDOW = 64n

/** Which counters have been had. A window and not a mark: a reconnect merges the relay's buffer with the live line. */
export class ReplayWindow {
  private highest = -1n
  private seen = 0n

  accept(counter: bigint): boolean {
    if (counter < 0n) return false
    if (this.highest < 0n || counter > this.highest) {
      const step = this.highest < 0n ? WINDOW : counter - this.highest
      this.seen = step >= WINDOW ? 1n : BigInt.asUintN(64, (this.seen << step) | 1n)
      this.highest = counter
      return true
    }
    const behind = this.highest - counter
    // Too old to tell a repeat from something merely late, and a guess in the sender's favour lets a replay in.
    if (behind >= WINDOW) return false
    const bit = 1n << behind
    if (this.seen & bit) return false
    this.seen |= bit
    return true
  }
}

interface Live { keys: SessionKeys; outgoing: bigint; replay: ReplayWindow; heard: boolean }

/** `first`: the first frame these keys have carried - nothing sent before it can be counted as received. */
export type Opened = { kind: 'body'; bytes: Buffer; first: boolean } | { kind: 'replayed' } | { kind: 'unreadable' }

/**
 * The live keys of each device. In memory alone: a counter must never repeat under a key, and the surest way
 * is for the key not to outlive the process.
 */
export class DeviceSessions {
  private readonly devices = new Map<string, Live>()
  /** Keys somebody offered for a device that has some already: they wait for a frame only that device could seal. */
  private readonly offered = new Map<string, Live>()

  private live(keys: SessionKeys): Live {
    return { keys, outgoing: 0n, replay: new ReplayWindow(), heard: false }
  }

  install(deviceId: string, keys: SessionKeys): void {
    this.devices.set(deviceId, this.live(keys))
    this.offered.delete(deviceId)
  }

  /** A handshake travels in the open, so it alone never replaces keys in use. */
  offer(deviceId: string, keys: SessionKeys): void {
    (this.devices.has(deviceId) ? this.offered : this.devices).set(deviceId, this.live(keys))
  }

  close(deviceId: string): void {
    this.devices.delete(deviceId)
    this.offered.delete(deviceId)
  }

  isOpen(deviceId: string): boolean {
    return this.devices.has(deviceId)
  }

  openDevices(): string[] {
    return [...this.devices.keys()]
  }

  seal(deviceId: string, to: Buffer, from: Buffer, body: Uint8Array, type = SEALED): Buffer | undefined {
    const live = this.devices.get(deviceId)
    if (!live) return undefined
    const counter = ++live.outgoing
    const header = buildFrame(type, to, from, counter, Buffer.alloc(0))
    return buildFrame(type, to, from, counter, seal(live.keys.toDevice, live.keys.prefixToDevice, counter, header, body))
  }

  /** The tag before the window: the counter is plain text, and one made up would push every real frame out. */
  open(deviceId: string, envelope: Envelope): Opened {
    const live = this.devices.get(deviceId)
    if (!live || envelope.counter < 0n) return { kind: 'unreadable' }
    const bytes = this.read(live, envelope)
    if (bytes) {
      if (!live.replay.accept(envelope.counter)) return { kind: 'replayed' }
      const first = !live.heard
      live.heard = true
      return { kind: 'body', bytes, first }
    }
    const waiting = this.offered.get(deviceId)
    const proof = waiting && this.read(waiting, envelope)
    if (!waiting || !proof) return { kind: 'unreadable' }
    waiting.replay.accept(envelope.counter)
    waiting.heard = true
    this.devices.set(deviceId, waiting)
    this.offered.delete(deviceId)
    return { kind: 'body', bytes: proof, first: true }
  }

  private read(live: Live, { type, to, from, counter, body }: Envelope): Buffer | undefined {
    return unseal(live.keys.toAgent, live.keys.prefixToAgent, counter, buildFrame(type, to, from, counter, Buffer.alloc(0)), body)
  }
}
