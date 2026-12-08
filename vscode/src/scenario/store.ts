import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { claudeHome } from '../cli'
import { bookFile, processAlive, putFile, ScenarioFile } from './file'
import {
  emptyQueue, finished, newId, queueOf, runOf, same, scenarioOf, scenarioText, scheduleOf, SCENARIO_VERSION, scopeOf, usableId,
  type Queue, type Queued, type Run, type RunSummary, type Scenario, type Schedule, type Scope,
} from './model'
import { abandoned, armedHour, claimHour, identify, keepOnly, keepQueue, putSchedule, refuseQueued, settleHour, stepQueue, summarise, type Ahead, type QueueMove } from './rules'

const isDirectory = (path: string): boolean => {
  try { return statSync(path).isDirectory() } catch { return false }
}
const parse = (text: string): any => {
  try { return JSON.parse(text) } catch { return undefined }
}

// --- The shelves: <project>/.claude/scenarios and ~/.claude/scenarios ------------

const ORDER = '.order.json'

export class ScenarioStore {
  constructor(private readonly cwd: string, private readonly home = claudeHome()) {}

  directory(scope: Scope): string {
    return scopeOf(scope) === 'user' ? join(this.home, 'scenarios') : join(this.cwd, '.claude', 'scenarios')
  }

  private path(id: string, scope: Scope): string {
    return join(this.directory(scope), `${id}.json`)
  }

  all(): Scenario[] {
    return [...(this.shelf('project') ?? []), ...(this.shelf('user') ?? [])]
  }

  find(id: string, scope: Scope): Scenario | undefined {
    return this.shelf(scope)?.find((one) => one.id === id)
  }

  /** Undefined for a shelf that could not be read: what hangs on its scenarios must not be thrown away over it. */
  shelf(scope: Scope): Scenario[] | undefined {
    const directory = this.directory(scope)
    if (!isDirectory(directory)) return isDirectory(scopeOf(scope) === 'user' ? dirname(this.home) : this.cwd) ? [] : undefined
    let names: string[]
    try { names = readdirSync(directory) } catch { return undefined }
    const order = this.order(directory)
    const rank = (id: string): number => (order.includes(id) ? order.indexOf(id) : Number.MAX_SAFE_INTEGER)
    return names
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .flatMap((name) => this.read(join(directory, name), name.slice(0, -5), scopeOf(scope)))
      .sort((a, b) => rank(a.id) - rank(b.id) || a.createdAt - b.createdAt)
  }

  private read(path: string, name: string, scope: Scope): Scenario[] {
    try {
      const stat = statSync(path)
      const raw = parse(readFileSync(path, 'utf8'))
      if (!stat.isFile() || !raw || typeof raw !== 'object' || Array.isArray(raw)) return []
      const scenario = scenarioOf(raw, scope)
      return [{
        ...scenario,
        id: scenario.id.trim() || name,
        name: scenario.name.trim() ? scenario.name : 'Untitled',
        createdAt: scenario.createdAt || Math.trunc(stat.mtimeMs),
        updatedAt: scenario.updatedAt || Math.trunc(stat.mtimeMs),
      }]
    } catch {
      return []
    }
  }

  private order(directory: string): string[] {
    const stored = new ScenarioFile(join(directory, ORDER)).read()
    const order = stored && stored !== 'missing' ? parse(stored.text)?.order : undefined
    return Array.isArray(order) ? order.filter((id) => typeof id === 'string') : []
  }

  /** Moves it along the shelf, or to the other one; the code of what went wrong, or nothing. */
  place(id: string, from: Scope, to: Scope, before: string): string | undefined {
    if (!usableId(id)) return 'scenarioGone'
    const source = scopeOf(from), target = scopeOf(to)
    const failed = source === target ? undefined : this.move(id, source, target)
    if (failed) return failed
    const standing = this.shelf(target)?.map((one) => one.id)
    if (!standing) return 'orderNotWritten'
    if (!standing.includes(id)) return 'scenarioGone'
    const order = standing.filter((one) => one !== id)
    const at = before ? order.indexOf(before) : -1
    order.splice(at < 0 ? order.length : at, 0, id)
    return putFile(join(this.directory(target), ORDER), JSON.stringify({ order }, null, 4)) ? undefined : 'orderNotWritten'
  }

  private move(id: string, from: Scope, to: Scope): string | undefined {
    const file = this.path(id, from), landing = this.path(id, to)
    if (!existsSync(file)) return 'scenarioGone'
    if (existsSync(landing)) return 'scenarioOnBothShelves'
    try {
      mkdirSync(dirname(landing), { recursive: true })
      try { renameSync(file, landing) } catch {
        // The home and the project may be on two disks, where nothing can be renamed across.
        writeFileSync(landing, readFileSync(file), { flag: 'wx' })
        rmSync(file)
      }
      return undefined
    } catch {
      return 'scenarioNotMoved'
    }
  }

  save(scenario: Scenario, scope: Scope): Scenario | undefined {
    const chosen = scopeOf(scope), now = Date.now()
    const stored: Scenario = {
      ...scenario,
      version: SCENARIO_VERSION,
      id: usableId(scenario.id) ? scenario.id : newId(),
      name: scenario.name.trim() ? scenario.name : 'Untitled',
      createdAt: scenario.createdAt > 0 ? scenario.createdAt : now,
      updatedAt: now,
      scope: chosen,
    }
    if (!putFile(this.path(stored.id, chosen), scenarioText(stored))) return undefined
    try { rmSync(this.path(stored.id, chosen === 'user' ? 'project' : 'user'), { force: true }) } catch { /* it stays on both */ }
    return stored
  }

  delete(id: string, scope: Scope): boolean {
    if (!usableId(id)) return false
    try {
      rmSync(this.path(id, scope))
      return true
    } catch {
      return false
    }
  }

  duplicate(id: string, scope: Scope): Scenario | undefined {
    const source = this.find(id, scope)
    return source && this.save({
      ...source,
      id: newId(), name: `${source.name} copy`, createdAt: 0, updatedAt: 0,
      inputs: source.inputs.map((input) => ({ ...input, id: newId() })),
      stages: source.stages.map((stage) => ({
        ...stage, id: newId(),
        cards: stage.cards.map((card) => ({ ...card, id: newId(), slots: card.slots.map((slot) => ({ ...slot, id: newId() })) })),
      })),
    }, scope)
  }
}

// --- The runs: ~/.amazing-claude-code/scenario-runs/<project>/<run> --------------

const RECORD = 'run.json'
const SUMMARY = 'summary.json'
const OWNER = 'vscode-owner'
/** A run being walked is written at least twice a minute, whoever walks it. */
const SILENT_MS = 90_000

export class RunStore {
  private readonly base: string
  /** When runs whose walker may still be alive were found silent: closed only if they still are at the next look. */
  private readonly suspects = new Map<string, number>()

  constructor(cwd: string) {
    this.base = dirname(bookFile('scenario-runs', cwd, '-'))
  }

  private file(id: string, name: string): string | undefined {
    return usableId(id) ? join(this.base, id, name) : undefined
  }

  private json(id: string, name: string): any {
    const path = this.file(id, name)
    try { return path ? JSON.parse(readFileSync(path, 'utf8')) : undefined } catch { return undefined }
  }

  private ids(): string[] {
    try { return readdirSync(this.base).filter(usableId) } catch { return [] }
  }

  summaries(): RunSummary[] {
    return this.ids()
      .map((id) => this.json(id, SUMMARY) as RunSummary | undefined)
      .filter((one): one is RunSummary => Boolean(one?.id && one.state))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  conversations(): string[] {
    return this.ids()
      .flatMap((id) => this.read(id) ?? [])
      .sort((a, b) => a.startedAt - b.startedAt)
      .flatMap((run) => [run.headConversationId, ...run.steps.map((step) => step.conversationId)])
      .filter(Boolean)
  }

  read(id: string): Run | undefined {
    return runOf(this.json(id, RECORD))
  }

  keep(run: Run, now = Date.now()): boolean {
    const path = this.file(run.id, RECORD)
    if (!path) return false
    const { scope: _, ...snapshot } = run.snapshot
    const stamped = { ...run, snapshot, writtenAt: now } as Run
    return putFile(path, JSON.stringify(stamped)) && putFile(join(dirname(path), SUMMARY), JSON.stringify(summarise(stamped)))
  }

  /** Says which process walks it - what tells a run left by a dead window from one going in the next. */
  own(id: string): void {
    const path = this.file(id, OWNER)
    if (path) putFile(path, String(process.pid))
  }

  delete(id: string): void {
    if (usableId(id)) rmSync(join(this.base, id), { recursive: true, force: true })
  }

  star(id: string, starred: boolean): boolean {
    const run = this.read(id)
    return Boolean(run && this.keep({ ...run, starred }, run.writtenAt))
  }

  /** The record of an ended run, taken to be carried on so that no other window can take it too. */
  reopen(id: string): Run | 'runBusy' | 'runGone' {
    const path = this.file(id, RECORD)
    if (!path || !existsSync(path)) return 'runGone'
    return new ScenarioFile(path).underLock(() => {
      const run = this.read(id)
      if (!run) return 'runGone'
      if (!finished(run.state)) return 'runBusy'
      this.own(id)
      this.keep({ ...run, state: 'starting' })
      return run
    }) ?? 'runBusy'
  }

  /** Closes the runs nobody walks any more; true when there were any. */
  repairAbandoned(alive: Set<string>, now = Date.now()): boolean {
    let found = false
    for (const { id, state } of this.summaries()) {
      if (finished(state) || alive.has(id)) continue
      const run = this.read(id)
      if (!run || !this.isLeft(run, now)) continue
      this.suspects.delete(id)
      this.keep(finished(run.state) ? run : abandoned(run, now), now)
      found = true
    }
    return found
  }

  private isLeft(run: Run, now: number): boolean {
    let owner = 0
    try { owner = Number.parseInt(readFileSync(this.file(run.id, OWNER)!, 'utf8'), 10) || 0 } catch { /* an IDE's */ }
    if (owner === process.pid || (owner > 0 && !processAlive(owner))) return true
    if (now - run.writtenAt < SILENT_MS) return false
    // After the machine has slept everything looks silent, so the one look is not enough.
    if (this.suspects.get(run.id) === run.writtenAt) return true
    this.suspects.set(run.id, run.writtenAt)
    return false
  }
}

// --- The queue and the hours -----------------------------------------------------

export class QueueStore {
  constructor(cwd: string, private readonly file = new ScenarioFile(bookFile('scenario-queues', cwd, 'queue.json'))) {}

  /** Undefined when it could not be read. */
  stored(): Queue | undefined {
    return this.file.look(() => this.read())
  }

  edit(change: (queue: Queue) => Queue): boolean {
    return this.file.underLock(() => {
      const current = this.read()
      if (!current) return false
      const wanted = change(current)
      return same(wanted, current) || this.write(wanted)
    }) ?? false
  }

  keepOnly(project: Scenario[] | undefined, user: Scenario[] | undefined): Queue | undefined {
    return this.file.look(() => {
      const current = this.read()
      const wanted = current && keepQueue(current, project, user)
      return !wanted || same(wanted, current) || !this.write(wanted) ? current : wanted
    })
  }

  /** Read, decided and written in one go, so that of two windows only one starts the next run. */
  claimNext(ahead: (queue: Queue) => Ahead, runId: string, now: number): QueueMove {
    return this.file.look((): QueueMove => {
      const current = this.read()
      if (!current) return { kind: 'wait' }
      const move = stepQueue(current, ahead(current), runId, now)
      return move.kind === 'wait' || this.write(move.queue) ? move : { kind: 'wait' }
    }) ?? { kind: 'wait' }
  }

  putBack(entry: Queued, why: string): void {
    this.edit((queue) => refuseQueued(queue, entry, why))
  }

  private read(): Queue | undefined {
    const stored = this.file.read()
    if (stored === 'missing') return emptyQueue()
    const raw = stored && parse(stored.text)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? queueOf(raw) : undefined
  }

  private write(queue: Queue): boolean {
    return this.file.put(JSON.stringify(queue))
  }
}

export class ScheduleStore {
  constructor(cwd: string, private readonly file = new ScenarioFile(bookFile('scenario-schedules', cwd, 'schedules.json'))) {}

  stored(): Schedule[] | undefined {
    return this.file.look(() => this.read())
  }

  put(schedule: Schedule): boolean {
    return this.edit((list) => putSchedule(list, schedule)) !== undefined
  }

  remove(id: string): boolean {
    return this.edit((list) => (id ? list.filter((one) => one.id !== id) : list)) !== undefined
  }

  keepOnly(project: Scenario[] | undefined, user: Scenario[] | undefined): Schedule[] | undefined {
    return this.file.look(() => {
      const current = this.read()
      const wanted = current && keepOnly(current, project, user)
      return !wanted || same(wanted, current) || !this.write(wanted) ? current : wanted
    })
  }

  /** True for the one window that took the hour. */
  claim(schedule: Schedule, now: number): boolean {
    return this.file.underLock(() => {
      const current = this.read()
      const claimed = current && claimHour(current, schedule.id, schedule.nextAt, armedHour(schedule, now))
      return Boolean(claimed && this.write(claimed))
    }) ?? false
  }

  settle(id: string, due: number, firedAt: number, ran: boolean): void {
    this.edit((list) => settleHour(list, id, due, firedAt, ran))
  }

  private edit(change: (list: Schedule[]) => Schedule[]): Schedule[] | undefined {
    return this.file.underLock(() => {
      const current = this.read()
      if (!current) return undefined
      const wanted = change(current)
      return same(wanted, current) || this.write(wanted) ? wanted : undefined
    })
  }

  private read(): Schedule[] | undefined {
    const stored = this.file.read()
    if (stored === 'missing') return []
    const raw = stored && parse(stored.text)
    if (!Array.isArray(raw)) return undefined
    const list = raw.filter((one) => one && typeof one === 'object').map(scheduleOf)
    const named = identify(list)
    if (!same(named, list)) this.write(named)
    return named
  }

  private write(list: Schedule[]): boolean {
    return this.file.put(JSON.stringify(list))
  }
}

// --- The conversations of runs, which the history does not list -----------------

const MAX_CONVERSATIONS = 4000

export class ScenarioConversations {
  private readonly file: ScenarioFile

  constructor(private readonly cwd: string) {
    this.file = new ScenarioFile(bookFile('scenario-conversations', cwd, 'conversations.json'))
  }

  all(): Set<string> {
    return new Set(this.file.look(() => this.known()) ?? [])
  }

  note(id: string): void {
    this.edit((ids) => (ids.includes(id) ? ids : [...ids, id]))
  }

  release(id: string): void {
    this.edit((ids) => ids.filter((one) => one !== id))
  }

  private edit(change: (ids: string[]) => string[]): void {
    this.file.underLock(() => {
      const known = this.known()
      const wanted = known && change(known)
      if (wanted && !same(wanted, known)) this.write(wanted)
    })
  }

  /** The book unread is undefined, and hides nothing; a book not there yet is filled from the runs there are. */
  private known(): string[] | undefined {
    const stored = this.file.read()
    if (stored === 'missing') {
      const past = new RunStore(this.cwd).conversations()
      if (past.length) this.write(past)
      return past
    }
    const ids = stored && parse(stored.text)?.ids
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : undefined
  }

  private write(ids: string[]): void {
    this.file.put(JSON.stringify({ ids: [...new Set(ids)].slice(-MAX_CONVERSATIONS) }))
  }
}

/** Run conversations, for whoever lists the project's. */
export const runConversations = (cwd: string): Set<string> => new ScenarioConversations(cwd).all()
