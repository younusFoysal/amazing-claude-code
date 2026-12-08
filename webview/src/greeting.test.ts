import { describe, expect, it } from 'vitest'
import { ago, hello, LINES, nextLine } from './greeting'

describe('the greeting', () => {
  it('knows the time of day', () => {
    expect([2, 9, 14, 21].map(hello)).toEqual(['Still up', 'Good morning', 'Good afternoon', 'Good evening'])
  })

  it('never says the same thing twice running', () => {
    let before = ''
    for (let i = 0; i < 200; i++) {
      const line = nextLine()
      expect(LINES).toContain(line)
      expect(line).not.toBe(before)
      before = line
    }
  })

  it('says how long ago', () => {
    const now = Date.parse('2026-06-10T12:00:00Z')
    expect(ago(now - 30_000, now)).toBe('now')
    expect(ago(now - 5 * 60_000, now)).toBe('5m')
    expect(ago(now - 3 * 3_600_000, now)).toBe('3h')
    expect(ago(now - 2 * 86_400_000, now)).toBe('2d')
  })
})
