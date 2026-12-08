import { daysTogether, figure, isActive, type Book, type Mark, type Sum } from './book'

/*
 * The rules of Achievements.kt, line for line: ids and thresholds must match it and webview/src/stats/catalogue.ts
 * (the test reads the Kotlin). A book of this extension starts at its version 5, so there is nothing to forget.
 */

const TIERS = 5
type Metrics = Record<string, number>
interface Definition { id: string; metric: string; ladder?: number[]; milestone?: number }

const ladder = (id: string, metric: string, ...steps: number[]): Definition => ({ id, metric, ladder: steps })
const milestone = (id: string, metric: string, line: number): Definition => ({ id, metric, milestone: line })

export const ALL: Definition[] = [
  ladder('steady-hand', 'bestStreak', 3, 7, 14, 30, 60),
  milestone('month-straight', 'bestStreak', 30),
  ladder('quarter', 'activeDays', 7, 21, 45, 70, 90),
  ladder('weekend-crew', 'weekendDays', 1, 5, 10, 25, 50),
  ladder('early-riser', 'earlyPrompts', 10, 50, 150, 500, 1200),
  ladder('night-shift', 'latePrompts', 10, 50, 150, 500, 1200),
  ladder('full-week', 'fullWeeks', 1, 2, 4, 8, 16),
  ladder('second-wind', 'returns', 1, 2, 3, 5, 10),
  ladder('two-hundred', 'sessions', 5, 25, 50, 100, 200),
  ladder('a-year-in', 'daysSinceFirst', 7, 30, 90, 180, 365),
  ladder('home-for-the-holidays', 'holidayDaysOff', 1, 2, 5, 9, 18),
  ladder('sprint', 'maxTurnsInHour', 5, 10, 20, 35, 60),
  ladder('quick-turn', 'quickTurns', 25, 150, 600, 1500, 3000),
  ladder('long-haul', 'longTurns', 5, 50, 250, 800, 2000),
  milestone('first-diff', 'edits', 1),
  ladder('lines-written', 'linesAdded', 50_000, 350_000, 2_500_000, 15_000_000, 100_000_000),
  ladder('big-diff', 'biggestEdit', 150, 400, 900, 1600, 2500),
  ladder('surgeon', 'singleLineEdits', 10, 50, 150, 400, 1000),
  ladder('refactor', 'maxFilesInTurn', 3, 8, 16, 30, 50),
  ladder('housekeeper', 'linesRemoved', 500, 2500, 10000, 40000, 100000),
  ladder('test-first', 'testTurns', 10, 50, 150, 400, 1000),
  ladder('rollback', 'editsRefused', 1, 10, 40, 100, 250),
  ladder('reader', 'reads', 100, 1000, 5000, 15000, 40000),
  ladder('grep-hound', 'searches', 50, 500, 2500, 8000, 25000),
  ladder('shell', 'commands', 100, 1000, 6000, 25000, 100000),
  ladder('writer', 'writes', 10, 100, 500, 2000, 7500),
  ladder('todo-keeper', 'todosDone', 5, 25, 75, 200, 500),
  ladder('planner', 'plansApproved', 1, 10, 30, 80, 200),
  ladder('mcp', 'mcpConnected', 1, 3, 6, 10, 15),
  ladder('plugin-shelf', 'plugins', 1, 3, 6, 12, 20),
  ladder('slash', 'slashCommands', 1, 3, 7, 12, 20),
  ladder('attachment', 'attachments', 10, 100, 400, 1200, 4000),
  milestone('forked', 'forks', 1),
  ladder('fork-master', 'maxForksInTree', 2, 5, 10, 25, 50),
  ladder('deep-tree', 'maxDepth', 1, 2, 3, 4, 5),
  ladder('quoted', 'quotes', 10, 50, 150, 400, 1000),
  ladder('historian', 'historian', 1, 5, 15, 40, 100),
  milestone('remote', 'devicesPaired', 1),
  ladder('on-the-road', 'phonePrompts', 5, 50, 150, 400, 1000),
  ladder('watched', 'watched', 1, 5, 15, 40, 100),
  ladder('ceiling', 'ranOutFiveHour', 1, 5, 20, 60, 150),
  ladder('thanks', 'thanks', 1, 2, 3),
]

/** The CLI's own commands; a person's own skills do not count for "Slash". */
const BUILT_IN = new Set([
  'clear', 'compact', 'context', 'cost', 'doctor', 'effort', 'fork', 'help', 'init', 'memory', 'model', 'permissions', 'plugins', 'release-notes', 'resume',
  'review', 'status', 'usage', 'mcp', 'config', 'hooks', 'agents', 'skills', 'rewind', 'export', 'stats', 'todos', 'bug', 'login', 'logout',
])

const SUMMED: Sum[] = [
  'earlyPrompts', 'latePrompts', 'sessions', 'quickTurns', 'longTurns', 'edits', 'linesAdded', 'linesRemoved', 'singleLineEdits', 'testTurns', 'editsRefused',
  'todosDone', 'plansApproved', 'attachments', 'forks', 'quotes', 'historian', 'phonePrompts', 'watched',
]
const MARKED: Mark[] = ['maxTurnsInHour', 'biggestEdit', 'maxFilesInTurn', 'mcpConnected', 'plugins', 'maxForksInTree', 'maxDepth']

/** Days since the epoch, so that calendars are plain arithmetic. The first of them was a Thursday. */
export const dayNumber = (date: string): number => Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000)
const weekday = (day: number): number => (day + 3) % 7

/** All of these take the days in order, each once. */
export const bestStreak = (days: number[]): number => {
  let best = 0, run = 0
  days.forEach((day, at) => { run = days[at - 1] === day - 1 ? run + 1 : 1; best = Math.max(best, run) })
  return best
}
export const fullWeeks = (days: number[]): number => {
  const weeks = new Map<number, number>()
  for (const day of days) { const week = Math.floor((day + 3) / 7); weeks.set(week, (weeks.get(week) ?? 0) + 1) }
  return [...weeks.values()].filter((size) => size === 7).length
}
/** Back after a week or more without a mark. */
export const returns = (days: number[]): number => days.filter((day, at) => at > 0 && day - days[at - 1]! - 1 >= 7).length

/** December 24 to January 1: the days already over, after counting began, with nothing done on them. */
export const holidayDaysOff = (days: number[], since: number, today: number): number => {
  const active = new Set(days)
  let off = 0
  for (let day = since; day < today; day++) {
    const date = new Date(day * 86_400_000)
    const [month, number] = [date.getUTCMonth(), date.getUTCDate()]
    if (((month === 11 && number >= 24) || (month === 0 && number === 1)) && !active.has(day)) off++
  }
  return off
}

const metricsOf = (book: Book, today: string, since: string): Metrics => {
  const out: Metrics = { reads: 0, searches: 0, commands: 0, writes: 0 }
  for (const name of [...SUMMED, ...MARKED]) out[name] = 0
  const days: number[] = []
  const slash = new Set<string>(), thanks = new Set<string>(), windows = { total: 0 }
  for (const [date, day] of daysTogether(book)) {
    const number = dayNumber(date)
    if (Number.isNaN(number)) continue
    if (isActive(day)) days.push(number)
    for (const name of SUMMED) out[name]! += figure(day, name)
    for (const name of MARKED) out[name] = Math.max(out[name]!, figure(day, name))
    const tool = (name: string): number => day.tools?.[name] ?? 0
    out['reads']! += tool('Read')
    out['searches']! += tool('Grep') + tool('Glob')
    out['commands']! += tool('Bash')
    out['writes']! += tool('Write')
    for (const name of day.slash ?? []) if (BUILT_IN.has(name)) slash.add(name)
    for (const way of day.thanksWays ?? []) thanks.add(way)
    windows.total += day.ranOutWindows?.length ?? 0
  }
  const now = dayNumber(today)
  return {
    ...out,
    slashCommands: slash.size, thanks: thanks.size, ranOutFiveHour: windows.total, devicesPaired: book.devicesPaired,
    activeDays: days.length, weekendDays: days.filter((day) => weekday(day) >= 5).length,
    bestStreak: bestStreak(days), fullWeeks: fullWeeks(days), returns: returns(days),
    daysSinceFirst: days.length ? Math.max(0, now - days[0]! + 1) : 0,
    holidayDaysOff: holidayDaysOff(days, dayNumber(since), now),
  }
}

export interface State { id: string; tier: number; steps: number; value: number; target?: number; line?: number; earned: Record<string, number> }

/** Where every achievement stands, with the moment of each new tier written into the book. */
export const evaluate = (book: Book, now: number, dateOf: (at: number) => string): State[] => {
  const metrics = metricsOf(book, dateOf(now), dateOf(book.since))
  return ALL.map(({ id, metric, ladder: steps, milestone: line }) => {
    const value = metrics[metric] ?? 0
    const crossed = line !== undefined ? (value >= line ? TIERS : 0) : steps!.filter((step) => value >= step).length
    // What was earned stays earned, even if the counting itself becomes stricter.
    const tier = Math.max(crossed, ...Object.keys(book.earned[id] ?? {}).map(Number))
    if (tier > 0) {
      const earned = (book.earned[id] ??= {})
      for (let one = line !== undefined ? TIERS : 1; one <= tier; one++) earned[one] ??= now
    }
    const target = line !== undefined ? (tier > 0 ? undefined : line) : steps![tier]
    const stands = tier === 0 ? undefined : line ?? steps![tier - 1]
    return { id, tier, steps: steps?.length ?? 1, value, ...(target !== undefined ? { target } : {}), ...(stands !== undefined ? { line: stands } : {}), earned: { ...book.earned[id] } }
  })
}
