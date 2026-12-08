import { createHash } from 'node:crypto'

/**
 * The shape of the statistics: the plugin's own file format (StatsData.kt), kept as plain JSON. Every figure
 * only grows - a count, a sum or a high-water mark - and one left out is a zero.
 */
export interface Day {
  /** 1440 bits, base64: the minutes something happened in. */
  minutes?: string
  tools?: Record<string, number>
  models?: Record<string, number>
  /** Hashes of the files edited: no path is written down. */
  files?: string[]
  slash?: string[]
  thanksWays?: string[]
  ranOutWindows?: string[]
  cost?: number
  updatedAt?: number
  [figure: string]: unknown
}
export type Hours = Record<string, number>
/** One folder of transcripts, under a hash of its path: tokens by the hour since the epoch, in all and by project. */
export interface TokenHome { readAt: number; hours: Hours; projects: Record<string, { name: string; hours: Hours }> }
export interface Book {
  version: number
  since: number
  devicesPaired: number
  rules: number
  projects: Record<string, { name: string; days: Record<string, Day> }>
  earned: Record<string, Record<string, number>>
  tokens: Record<string, TokenHome>
}

/** Two projects' counts add up; of two marks the higher one stands. */
export const SUMS = [
  'turns', 'prompts', 'sessions', 'forks', 'phonePrompts', 'phoneActions', 'earlyPrompts', 'latePrompts', 'quickTurns', 'longTurns', 'edits',
  'linesAdded', 'linesRemoved', 'singleLineEdits', 'testTurns', 'permissionsAsked', 'permissionsAllowed', 'permissionsDenied', 'editsRefused',
  'plansApproved', 'todosDone', 'attachments', 'quotes', 'historian', 'watched', 'turnMillis', 'tokensIn', 'tokensOut', 'tokensCacheRead', 'tokensCacheWrite', 'cost',
] as const
export const MARKS = [
  'maxTurnsInHour', 'biggestEdit', 'maxFilesInTurn', 'mcpConnected', 'plugins', 'longestSession', 'maxForksInTree', 'maxDepth', 'longestTurnMillis',
] as const
const COUNTS = ['tools', 'models'] as const
const LISTS = ['files', 'slash', 'thanksWays', 'ranOutWindows'] as const

export type Sum = (typeof SUMS)[number]
export type Mark = (typeof MARKS)[number]

export const figure = (day: Day, name: Sum | Mark): number => (typeof day[name] === 'number' ? (day[name] as number) : 0)
export const add = (day: Day, name: Sum, by = 1): void => { if (by) day[name] = figure(day, name) + by }
export const raise = (day: Day, name: Mark, to: number): void => { if (to > figure(day, name)) day[name] = to }
export const count = (day: Day, of: (typeof COUNTS)[number], name: string): void => {
  const counts = (day[of] ??= {})
  counts[name] = (counts[name] ?? 0) + 1
}
/** True when it was not on the list yet. */
export const list = (day: Day, of: (typeof LISTS)[number], value: string): boolean => {
  const values = (day[of] ??= [])
  if (values.includes(value)) return false
  values.push(value)
  return true
}

const MINUTES = 24 * 60
const bits = (text: string | undefined): Buffer => {
  const out = Buffer.alloc(MINUTES / 8)
  Buffer.from(text ?? '', 'base64').copy(out)
  return out
}
export const markMinute = (day: Day, minute: number): void => {
  if (minute < 0 || minute >= MINUTES) return
  const set = bits(day.minutes)
  set[minute >> 3]! |= 1 << (minute & 7)
  day.minutes = set.toString('base64')
}
export const minutesOf = (day: Day): number => {
  let total = 0
  for (let byte of bits(day.minutes)) for (; byte; byte &= byte - 1) total++
  return total
}

/** One day of the machine out of two projects' days. Minutes are joined: nobody lives a minute twice. */
const fold = (a: Day, b: Day): Day => {
  const out: Day = {}
  if (a.minutes || b.minutes) {
    const theirs = bits(b.minutes)
    out.minutes = Buffer.from(bits(a.minutes).map((byte, at) => byte | theirs[at]!)).toString('base64')
  }
  for (const name of SUMS) add(out, name, figure(a, name) + figure(b, name))
  for (const name of MARKS) raise(out, name, Math.max(figure(a, name), figure(b, name)))
  for (const name of COUNTS) {
    const counts: Record<string, number> = { ...a[name] }
    for (const [key, value] of Object.entries(b[name] ?? {})) counts[key] = (counts[key] ?? 0) + value
    if (Object.keys(counts).length) out[name] = counts
  }
  for (const name of LISTS) {
    const values = [...new Set([...(a[name] ?? []), ...(b[name] ?? [])])]
    if (values.length) out[name] = values
  }
  return out
}

/** Every project's days folded by date, in order: the statistics are a person's, not a project's. */
export const daysTogether = (book: Book): [string, Day][] => {
  const out = new Map<string, Day>()
  for (const project of Object.values(book.projects)) {
    for (const [date, day] of Object.entries(project.days)) out.set(date, fold(out.get(date) ?? {}, day))
  }
  return [...out].sort(([a], [b]) => (a < b ? -1 : 1))
}

export const isActive = (day: Day): boolean => Boolean(day.minutes) || figure(day, 'turns') > 0 || figure(day, 'prompts') > 0

export const emptyBook = (now: number): Book => ({ version: 1, since: now, devicesPaired: 0, rules: 5, projects: {}, earned: {}, tokens: {} })

const record = (value: unknown): Record<string, any> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : {})

/** The book as text, or nothing for a text that is none. */
export const decode = (text: string, now: number): Book | undefined => {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return undefined }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const book = { ...emptyBook(now), ...raw } as Book
  for (const key of ['projects', 'earned', 'tokens'] as const) book[key] = record(book[key])
  for (const project of Object.values(book.projects)) project.days = record(project.days)
  for (const home of Object.values(book.tokens)) { home.hours = record(home.hours); home.projects = record(home.projects) }
  return book
}

const pad = (value: number): string => String(value).padStart(2, '0')
export const dateOf = (at: number): string => {
  const date = new Date(at)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
/** Today of one project, made if it is not there yet. */
export const dayIn = (book: Book, key: string, name: string, at: number): Day => {
  const project = (book.projects[key] ??= { name, days: {} })
  if (name) project.name = name
  const day = (project.days[dateOf(at)] ??= {})
  day.updatedAt = at
  return day
}

const digest = (text: string): string => createHash('sha256').update(text).digest('base64url')
/** A project in the book: always the same for a path, and gives nothing of it away. */
export const keyOf = (path: string): string => `p-${digest(path.replaceAll('\\', '/')).slice(0, 16)}`
export const hashOf = (text: string): string => digest(text).slice(0, 12)

const HOUR_MS = 3_600_000

/** Tokens by calendar day here and now: each day's 24 hours. The calendar comes last, so a flight moves nothing. */
export const tokensByDay = (book: Book): Record<string, number[]> => {
  const out: Record<string, number[]> = {}
  for (const home of Object.values(book.tokens)) {
    for (const [hour, tokens] of Object.entries(home.hours)) {
      const at = Number(hour) * HOUR_MS
      const day = (out[dateOf(at)] ??= Array<number>(24).fill(0))
      day[new Date(at).getHours()]! += tokens
    }
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)))
}

export const tokensByProject = (book: Book): Map<string, { name: string; tokens: Record<string, number> }> => {
  const out = new Map<string, { name: string; tokens: Record<string, number> }>()
  for (const home of Object.values(book.tokens)) {
    for (const [key, project] of Object.entries(home.projects)) {
      const entry = out.get(key) ?? { name: project.name, tokens: {} }
      out.set(key, entry)
      for (const [hour, tokens] of Object.entries(project.hours)) {
        const date = dateOf(Number(hour) * HOUR_MS)
        entry.tokens[date] = (entry.tokens[date] ?? 0) + tokens
      }
    }
  }
  return out
}
