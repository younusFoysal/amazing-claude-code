import { existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setImmediate as breathe } from 'node:timers/promises'
import { hashOf, keyOf, type Book, type Hours } from './book'
import type { Ledger } from './ledger'

/*
 * The tokens Claude spent, out of the CLI's transcripts: the turns the panel sees leave out every subagent
 * (ClaudeTokenUsage.kt and TranscriptTokens.kt, rule for rule). A first reading is gigabytes, so it goes a
 * chunk at a time with the event loop let in between, and takes text out of bytes only for the lines it needs.
 */

const CHUNK = 256 * 1024
const MAX_DEPTH = 8
const HOUR_MS = 3_600_000
/** An answer reaches its file a while after the time it carries, so a reading starts behind the last one. */
export const SLACK_MS = 2 * 24 * HOUR_MS
const NEEDLE = Buffer.from('"usage"')
const NEWLINE = 10

interface Answer { at: number; tokens: number; directory: string }
type Answers = Map<number, Answer>

const hash = (text: string): number => {
  let out = 0
  for (let i = 0; i < text.length; i++) out = (Math.imul(31, out) + text.charCodeAt(i)) | 0
  return out >>> 0
}
/** Not the ids themselves: there are hundreds of thousands of them in a first reading. */
const answerKey = (message: string, request: string): number => hash(message) * 2 ** 21 + (hash(request) >>> 11)

const countLine = (line: string, answers: Answers): void => {
  let event: any
  try { event = JSON.parse(line) } catch { return }
  const usage = event?.message?.usage
  const at = Date.parse(event?.timestamp)
  if (!usage || Number.isNaN(at)) return
  const tokens = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((sum, name) => sum + (Number(usage[name]) || 0), 0)
  if (tokens <= 0) return
  const key = answerKey(String(event.message.id ?? ''), String(event.requestId ?? ''))
  const directory = String(event.cwd ?? '')
  const known = answers.get(key)
  if (!known) { answers.set(key, { at, tokens, directory }); return }
  // An answer is written once per block, with its usage so far: the largest is the whole, the earliest is when.
  known.tokens = Math.max(known.tokens, tokens)
  if (at < known.at || (at === known.at && directory < known.directory)) { known.at = at; known.directory = directory }
}

const scanFile = async (path: string, answers: Answers): Promise<void> => {
  const file = await open(path, 'r')
  try {
    let parts: Buffer[] = []
    const line = (bytes: Buffer): void => { if (bytes.includes(NEEDLE)) countLine(bytes.toString('utf8'), answers) }
    for (;;) {
      const { bytesRead, buffer } = await file.read(Buffer.allocUnsafe(CHUNK), 0, CHUNK)
      if (!bytesRead) break
      const chunk = buffer.subarray(0, bytesRead)
      let from = 0
      const first = chunk.indexOf(NEWLINE)
      if (first < 0) { parts.push(chunk); continue }
      if (parts.length) {
        line(Buffer.concat([...parts, chunk.subarray(0, first)]))
        parts = []
        from = first + 1
      }
      const end = chunk.lastIndexOf(NEWLINE)
      for (let hit = chunk.indexOf(NEEDLE, from); hit >= 0 && hit < end; hit = chunk.indexOf(NEEDLE, from)) {
        const start = chunk.lastIndexOf(NEWLINE, hit) + 1
        from = chunk.indexOf(NEWLINE, hit) + 1
        countLine(chunk.toString('utf8', Math.max(start, 0), from - 1), answers)
      }
      if (end + 1 < bytesRead) parts = [chunk.subarray(end + 1)]
      await breathe()
    }
    if (parts.length) line(Buffer.concat(parts))
  } finally { await file.close() }
}

const findFiles = async (root: string, since: number, depth = 1): Promise<string[]> => {
  const found: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) { if (depth < MAX_DEPTH) found.push(...(await findFiles(path, since, depth + 1).catch(() => []))) }
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: -1 }))
      if (mtimeMs >= since) found.push(path)
    }
  }
  return found
}

/**
 * The project a directory belongs to: the nearest one up the path that was opened here, else the repository,
 * else itself. The CLI runs in all sorts of places inside a project.
 */
export const projectOf = (directory: string, known: ReadonlyMap<string, string>): { key: string; name: string } => {
  const ancestors = [directory]
  for (let up = dirname(directory); up !== ancestors.at(-1); up = dirname(up)) ancestors.push(up)
  for (const folder of ancestors) {
    const key = keyOf(folder)
    const name = known.get(key)
    if (name !== undefined) return { key, name: name || basename(folder) }
  }
  const repository = ancestors.find((folder) => existsSync(join(folder, '.git'))) ?? directory
  return { key: keyOf(repository), name: basename(repository) || repository }
}

/** The larger of each hour: a reading may know only part of an old one, brought along by a resumed conversation. */
const merge = (into: Hours, read: Hours): void => {
  for (const [hour, tokens] of Object.entries(read)) if (tokens > (into[hour] ?? 0)) into[hour] = tokens
}
const spend = (into: Hours, hour: number, tokens: number): void => { into[hour] = (into[hour] ?? 0) + tokens }

export class Tokens {
  private running: Promise<void> | undefined
  private stopped = false
  private readonly home: string

  constructor(private readonly root: string, private readonly ledger: Ledger, private readonly log: (text: string) => void) {
    this.home = `h-${hashOf(root)}`
  }

  readAt(book: Book): number { return book.tokens[this.home]?.readAt ?? 0 }

  /** A first reading is under way: until it ends, no tokens does not mean none were spent. */
  get reading(): boolean { return this.running !== undefined && this.readAt(this.ledger.read()) === 0 }

  stop(): void { this.stopped = true }

  refresh(): Promise<void> {
    this.running ??= this.readAll()
      .catch((error) => this.log(`statistics: the transcripts were not read (${error?.code ?? error?.message ?? 'unknown'})`))
      .finally(() => { this.running = undefined })
    return this.running
  }

  private async readAll(): Promise<void> {
    if (!existsSync(this.root)) return
    const book = this.ledger.read()
    const now = Date.now()
    const last = this.readAt(book)
    const answers: Answers = new Map()
    for (const path of await findFiles(this.root, last ? last - SLACK_MS : 0)) {
      if (this.stopped) return
      await scanFile(path, answers).catch(() => {})
    }
    if (this.stopped) return

    const known = new Map(Object.entries(this.ledger.read().projects).map(([key, project]) => [key, project.name]))
    const hours: Hours = {}
    const projects: Record<string, { name: string; hours: Hours }> = {}
    const places = new Map<string, { name: string; hours: Hours }>()
    let done = 0
    for (const { at, tokens, directory } of answers.values()) {
      if (++done % 20_000 === 0) await breathe()
      const hour = Math.floor(at / HOUR_MS)
      spend(hours, hour, tokens)
      if (!directory) continue
      let place = places.get(directory)
      if (!place) {
        const { key, name } = projectOf(directory, known)
        places.set(directory, place = projects[key] ??= { name, hours: {} })
      }
      spend(place.hours, hour, tokens)
    }
    if (this.stopped) return
    this.ledger.update((into) => {
      const home = (into.tokens[this.home] ??= { readAt: 0, hours: {}, projects: {} })
      merge(home.hours, hours)
      for (const [key, { name, hours: read }] of Object.entries(projects)) {
        const project = (home.projects[key] ??= { name, hours: {} })
        if (name) project.name = name
        merge(project.hours, read)
      }
      home.readAt = Math.max(home.readAt, now)
    })
  }
}
