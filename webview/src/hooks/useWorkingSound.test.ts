import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WORKING_SOUND_AFTER, WORKING_SOUND_EVERY, repeatWorkingSound } from './useWorkingSound'

describe('the sound of an agent at work', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('leaves a quick answer silent', () => {
    const play = vi.fn()
    const stop = repeatWorkingSound(play)
    vi.advanceTimersByTime(WORKING_SOUND_AFTER - 1)
    stop()
    vi.advanceTimersByTime(60_000)
    expect(play).not.toHaveBeenCalled()
  })

  it('repeats until the work is done, and not after', () => {
    const play = vi.fn()
    const stop = repeatWorkingSound(play)
    vi.advanceTimersByTime(WORKING_SOUND_AFTER + 2 * WORKING_SOUND_EVERY)
    expect(play).toHaveBeenCalledTimes(3)
    stop()
    vi.advanceTimersByTime(60_000)
    expect(play).toHaveBeenCalledTimes(3)
  })
})
