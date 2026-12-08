const MAX_FRAMES = 2000
const MAX_BYTES = 8 * 1024 * 1024
const MAX_URGENT = 64

interface Queue { frames: Buffer[]; urgent: Buffer[]; bytes: number; resync: boolean }

/**
 * What waits to go out, a queue per device - a phone in a tunnel must not cost the one on the desk its feed.
 * One that overflows is dropped whole for a single "ask again from your last number": a feed with a hole
 * neither side can see would be worse, and the journal has all of it.
 */
export class RemoteOutbox {
  private readonly devices = new Map<string, Queue>()

  constructor(private readonly maxFrames = MAX_FRAMES, private readonly maxBytes = MAX_BYTES) {}

  private queue(deviceId: string): Queue {
    let queue = this.devices.get(deviceId)
    if (!queue) this.devices.set(deviceId, (queue = { frames: [], urgent: [], bytes: 0, resync: false }))
    return queue
  }

  offer(deviceId: string, frame: Buffer): void {
    const queue = this.queue(deviceId)
    if (queue.resync) return
    queue.frames.push(frame)
    queue.bytes += frame.length
    if (queue.frames.length > this.maxFrames || queue.bytes > this.maxBytes) this.collapse(deviceId)
  }

  /** A push: not a part of the feed, so not swept away with it. */
  offerUrgent(deviceId: string, frame: Buffer): void {
    const { urgent } = this.queue(deviceId)
    urgent.push(frame)
    if (urgent.length > MAX_URGENT) urgent.shift()
  }

  collapse(deviceId: string): void {
    const queue = this.queue(deviceId)
    queue.frames = []
    queue.bytes = 0
    queue.resync = true
  }

  /** The next frame to send. `resync` seals the marker for a device whose queue was dropped. */
  next(resync: (deviceId: string) => Buffer | undefined): Buffer | undefined {
    for (const [deviceId, queue] of this.devices) {
      if (queue.resync) {
        queue.resync = false
        const marker = resync(deviceId)
        if (marker) return marker
      }
      const frame = queue.urgent.shift() ?? queue.frames.shift()
      if (!frame) { this.devices.delete(deviceId); continue }
      queue.bytes = queue.frames.length ? queue.bytes - frame.length : 0
      return frame
    }
    return undefined
  }

  forget(deviceId: string): void {
    this.devices.delete(deviceId)
  }

  clear(): void {
    this.devices.clear()
  }
}
