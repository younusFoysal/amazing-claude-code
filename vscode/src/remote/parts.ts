import type { Json } from '../platform'

export const MAX_CHARS = 4 * 1024 * 1024
const MAX_PARTS = 40
const MAX_IN_FLIGHT = 2
const PATIENCE_MS = 3 * 60_000

export type Taken = { kind: 'waiting' } | { kind: 'whole'; text: string } | { kind: 'refused'; why: string }

interface Assembly { count: number; startedAt: number; slices: (string | undefined)[]; arrived: number; chars: number }

/** A message too big for a frame - a phone's photos - put back together. What is bounded here is memory. */
export class RemoteParts {
  private readonly building = new Map<string, Assembly>()

  constructor(private readonly clock: () => number = Date.now) {}

  take(deviceId: string, part: Json): Taken {
    const now = this.clock()
    for (const [key, one] of this.building) if (now - one.startedAt > PATIENCE_MS) this.building.delete(key)

    const { id, i, n, d } = part
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof d !== 'string') return { kind: 'refused', why: 'a part without its fields' }
    if (!Number.isInteger(n) || n < 2 || n > MAX_PARTS) return { kind: 'refused', why: 'a message of an impossible number of parts' }
    if (!Number.isInteger(i) || i < 0 || i >= n) return { kind: 'refused', why: 'a part out of its range' }

    const key = `${deviceId} ${id}`
    let assembly = this.building.get(key)
    if (!assembly) {
      const mine = [...this.building.keys()].filter((one) => one.startsWith(`${deviceId} `))
      if (mine.length >= MAX_IN_FLIGHT) this.building.delete(mine[0]!)
      assembly = { count: n, startedAt: now, slices: new Array(n), arrived: 0, chars: 0 }
      this.building.set(key, assembly)
    }
    if (assembly.count !== n) {
      this.building.delete(key)
      return { kind: 'refused', why: 'parts of one message disagree on how many there are' }
    }
    if (assembly.slices[i] !== undefined) return { kind: 'waiting' }
    assembly.chars += d.length
    if (assembly.chars > MAX_CHARS) {
      this.building.delete(key)
      return { kind: 'refused', why: 'a message over 4 MB' }
    }
    assembly.slices[i] = d
    if (++assembly.arrived < n) return { kind: 'waiting' }
    this.building.delete(key)
    return { kind: 'whole', text: assembly.slices.join('') }
  }

  forget(deviceId: string): void {
    for (const key of this.building.keys()) if (key.startsWith(`${deviceId} `)) this.building.delete(key)
  }
}

/** Only a message may be that big; everything else a phone says fits a frame many times over. */
export const mayArriveInParts = (whole: Json): boolean => whole['k'] === 'cmd' && ['prompt', 'queuePrompt'].includes(whole['b']?.type)
