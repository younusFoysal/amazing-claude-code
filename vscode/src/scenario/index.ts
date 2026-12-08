import type { ChildProcess } from 'node:child_process'
import type { ShellMessage, WebviewMessage } from '../../../webview/src/protocol'
import type { Feature, HubAccess, MakeFeature } from '../feature'
import { page, readLines, transcriptPath } from '../transcripts'
import { writeScenario } from './author'
import { ScenarioEngine } from './engine'
import { clamp, finished, newId, newRun, repeatOf, scenarioOf, scopeOf, type Queue, type Queued, type Run, type Scenario, type Scope } from './model'
import * as rules from './rules'
import { QueueStore, RunStore, ScenarioConversations, ScenarioStore, ScheduleStore } from './store'

const REDRAW_MS = 250
const LIVE_MS = 1000
const WRITE_MS = 2000
/** A quiet run is written too: its record's age is how another window knows somebody walks it. */
const VOUCH_MS = 30_000
const CLOCK_MS = 30_000
const MARK_CHARS = 40

interface Live { engine: ScenarioEngine; dirty: boolean; lastWrite: number }

/** The shelves, the runs going in this window, the queue and the hours. A port of ScenarioDesk.kt. */
class ScenarioDesk implements Feature {
  readonly name = 'scenarios'
  private readonly store: ScenarioStore
  private readonly runs: RunStore
  private readonly schedules: ScheduleStore
  private readonly queue: QueueStore
  private readonly conversations: ScenarioConversations
  private readonly live = new Map<string, Live>()
  private readonly drafts = new Map<string, ChildProcess>()
  private readonly clock: NodeJS.Timeout
  private redraw: NodeJS.Timeout | undefined
  private lastLive = 0
  private lastSent = ''
  private disposed = false

  constructor(private readonly hub: HubAccess) {
    const { cwd } = hub.at
    this.store = new ScenarioStore(cwd)
    this.runs = new RunStore(cwd)
    this.schedules = new ScheduleStore(cwd)
    this.queue = new QueueStore(cwd)
    this.conversations = new ScenarioConversations(cwd)
    this.safely(() => this.runs.repairAbandoned(new Set()))
    this.clock = setInterval(() => this.safely(() => {
      if (this.runs.repairAbandoned(new Set(this.live.keys()))) this.sendList()
      this.tickHours()
      this.stepQueue()
    }), CLOCK_MS)
  }

  private safely(work: () => void): void {
    try { work() } catch (error) { this.hub.at.log(`scenarios: ${String((error as Error)?.stack ?? error)}`) }
  }

  attached(): void {
    this.sendList()
  }

  handle(message: WebviewMessage): boolean {
    if (!message.type.startsWith('scenario')) return false
    switch (message.type) {
      case 'scenarios': this.sendList(); break
      case 'scenarioSave': this.save(message.scenario, message.scope); break
      case 'scenarioDelete': this.report(this.store.delete(message.id, message.scope) ? undefined : 'scenarioNotDeleted'); break
      case 'scenarioDuplicate': this.report(this.store.duplicate(message.id, message.scope) ? undefined : 'scenarioNotWritten'); break
      case 'scenarioPlace': this.report(this.store.place(message.id, message.from, message.to, message.before)); break
      case 'scenarioFetch': {
        const scenario = this.store.find(message.id, message.scope)
        this.hub.send({ type: 'scenarioFetched', id: message.id, scope: message.scope, ...(scenario ? { scenario } : {}) })
        break
      }
      case 'scenarioDraft': this.draft(message.id, message.description); break
      case 'scenarioDraftCancel': {
        const child = this.drafts.get(message.id)
        this.drafts.delete(message.id)
        child?.kill()
        break
      }
      case 'scenarioRun': this.refuse(this.launch(message.id, message.scope, message.inputs, '', newId(), false)); break
      case 'scenarioQueue': this.enqueue(message); break
      case 'scenarioQueueRemove': this.editQueue((queue) => rules.removeQueued(queue, message.entryId)); break
      case 'scenarioQueueMove': this.editQueue((queue) => rules.moveQueued(queue, message.entryId, message.by)); break
      case 'scenarioQueueMode': this.editQueue((queue) => rules.queuedMode(queue, message.entryId, message.afterSuccess)); break
      case 'scenarioQueueClear': this.editQueue(rules.clearQueue); break
      case 'scenarioQueueGoOn': if (this.editQueue(rules.letGo)) this.stepQueue(); break
      case 'scenarioSchedule': this.schedule(message); break
      case 'scenarioUnschedule': this.report(this.schedules.remove(message.scheduleId) ? undefined : 'schedulesNotWritten'); break
      case 'scenarioPause': this.live.get(message.runId)?.engine.pause(); break
      case 'scenarioResume': this.live.get(message.runId)?.engine.resume(); break
      case 'scenarioStop': this.live.get(message.runId)?.engine.stop(); break
      case 'scenarioAnswer': this.live.get(message.runId)?.engine.answer(message.allow, message.text); break
      case 'scenarioTell':
        if (message.text.trim() || message.images?.length) {
          this.refuse(this.live.get(message.runId)?.engine.tell(message.text, message.images ?? [], message.tokens) ? undefined : 'runOver')
        }
        break
      case 'scenarioContinue': this.carryOn(message.runId); break
      case 'scenarioOpen': {
        const run = this.live.get(message.runId)?.engine.run ?? this.runs.read(message.runId)
        if (run) this.sendRun(run)
        else this.refuse('runGone')
        break
      }
      case 'scenarioRunDelete':
        if (this.going(message.runId)) this.refuse('runBusy')
        else {
          this.runs.delete(message.runId)
          this.sendList()
        }
        break
      case 'scenarioRunStar':
        if (this.going(message.runId)) this.refuse('runBusy')
        else this.report(this.runs.star(message.runId, message.starred) ? undefined : 'runGone')
        break
      case 'scenarioLog': {
        const { runId, key, conversationId, before } = message
        const path = transcriptPath(this.hub.at.cwd, conversationId)
        const { entries, cursor } = path ? page(readLines(path), before) : { entries: [], cursor: undefined }
        this.hub.send({ type: 'scenarioLog', runId, key, found: entries.length > 0, events: entries, ...(cursor ? { cursor } : {}), ...(before ? { before } : {}) } as ShellMessage)
        break
      }
    }
    return true
  }

  // --- To the panel ------------------------------------------------------------

  private sendList(): void {
    const project = this.store.shelf('project'), user = this.store.shelf('user')
    const schedules = this.schedules.keepOnly(project, user)
    const queue = this.queue.keepOnly(project, user)
    this.hub.sendProject({
      type: 'scenarios', scenarios: [...(project ?? []), ...(user ?? [])], runs: this.runs.summaries(), schedules: schedules ?? [], schedulesUnread: !schedules, canShare: true,
    })
    this.sendQueue(queue)
    this.sendLive()
  }

  private sendQueue(queue = this.queue.stored()): void {
    this.hub.sendProject({ type: 'scenarioQueue', queue: queue ?? { waiting: [], runId: '', runName: '', raisedAt: 0, held: false, heldWhy: '', heldName: '' }, queueUnread: !queue })
  }

  private sendLive(): void {
    this.lastLive = Date.now()
    this.hub.sendProject({ type: 'scenarioLive', runs: [...this.live.values()].map(({ engine }) => rules.summarise(engine.run)) })
  }

  private sendRun(run: Run): void {
    const { limit, ...rest } = run
    this.hub.send({ type: 'scenarioRun', run: { ...rest, ...(limit ? { limit } : {}) } })
  }

  private refuse(code: string | undefined): void {
    if (code) this.hub.send({ type: 'scenarioOutcome', ok: false, code })
  }

  private report(code: string | undefined): void {
    this.refuse(code)
    this.sendList()
  }

  private announce(title: string, body: string): void {
    this.hub.at.notify?.(`${title}: ${body}`)
  }

  // --- The shelves ----------------------------------------------------------------

  private save(raw: Scenario, scope: Scope): void {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.stages)) return this.refuse('scenarioBroken')
    const shelf = scopeOf(scope || raw.scope)
    const scenario = this.store.save(scenarioOf(raw, shelf), shelf)
    if (!scenario) return this.refuse('scenarioNotWritten')
    this.hub.send({ type: 'scenarioSaved', scenario })
    this.sendList()
  }

  private draft(id: string, description: string): void {
    if (!id) return
    const drafted = (answer: { scenario?: Scenario; error?: string }): void => this.hub.send({ type: 'scenarioDrafted', id, ...answer })
    const exe = this.hub.executable()
    if (!description.trim()) return drafted({ error: 'Describe the round of work first.' })
    if (!exe) return drafted({ error: 'Claude Code executable not found.' })
    this.drafts.set(id, writeScenario({ exe, cwd: this.hub.at.cwd, ...this.starting(), settingSources: this.hub.settingSources(), description }, (answer) => {
      if (this.drafts.delete(id) && !this.disposed) drafted(answer)
    }))
  }

  // --- The runs ---------------------------------------------------------------------

  private going(runId: string): boolean {
    if (this.live.has(runId)) return true
    const run = this.runs.read(runId)
    return Boolean(run && !finished(run.state))
  }

  private starting(): { model: string; effort: string } {
    const pref = (key: string): string => this.hub.at.getState<string>('global', key) ?? ''
    return { model: pref('newTabModel') || pref('lastModel'), effort: pref('newTabEffort') || pref('lastEffort') || 'auto' }
  }

  private engineFor(run: Run): ScenarioEngine {
    const { model, effort } = this.starting()
    return new ScenarioEngine(run, {
      exe: this.hub.executable()!, cwd: this.hub.at.cwd, defaultModel: model, defaultEffort: effort,
      settingSources: this.hub.settingSources(), bypassAllowed: this.hub.bypassAllowed(),
      changed: () => {
        const holder = this.live.get(run.id)
        if (holder) holder.dirty = true
      },
      finished: (record) => this.ended(record),
      notify: (text) => {
        const holder = this.live.get(run.id)
        if (holder) this.announce(this.markOf(holder.engine.run), text)
      },
      named: (id) => this.conversations.note(id),
      log: (text) => this.hub.at.log(text),
    })
  }

  private walk(run: Run, begin: (engine: ScenarioEngine) => void): void {
    const engine = this.engineFor(run)
    this.live.set(run.id, { engine, dirty: false, lastWrite: Date.now() })
    this.redraw ??= setInterval(() => this.safely(() => this.pulse()), REDRAW_MS)
    this.sendLive()
    try {
      begin(engine)
      if (this.live.has(run.id)) this.runs.keep(engine.run)
    } catch (error) {
      this.hub.at.log(`scenarios: a run would not start: ${String((error as Error)?.stack ?? error)}`)
      engine.abandon()
      this.release(run.id)
      this.runs.keep({ ...run, state: 'failed', failure: 'crashed', finishedAt: Date.now() })
    }
    this.sendList()
  }

  private release(runId: string): void {
    this.live.delete(runId)
    if (this.live.size > 0) return
    clearInterval(this.redraw)
    this.redraw = undefined
  }

  /** Raises a run; the code of why not, or nothing. */
  private launch(id: string, scope: Scope, inputs: Record<string, string>, from: string, runId: string, scheduled: boolean): string | undefined {
    const scenario = this.store.find(id, scope)
    const wrong = this.wrongWith(scenario, inputs)
    if (wrong || !scenario) return wrong
    if (!this.hub.executable()) return 'noClaude'
    const run = newRun({
      id: runId, scenarioId: scenario.id, scenarioName: scenario.name, scope: scenario.scope, snapshot: scenario, startedAt: Date.now(),
      runFrom: from, inputs: rules.answersFor(scenario, inputs), total: rules.cardRuns(scenario),
    })
    this.runs.own(run.id)
    this.runs.keep(run)
    this.hub.send({ type: 'scenarioStarted', runId, ...(scheduled ? { scheduled } : {}) })
    this.walk(run, (engine) => engine.begin())
    return undefined
  }

  private wrongWith(scenario: Scenario | undefined, inputs: Record<string, string>): string | undefined {
    if (!scenario) return 'scenarioGone'
    if (!rules.runnable(scenario)) return 'scenarioBroken'
    return rules.missingInputs(scenario, inputs).length ? 'scenarioMissingInput' : undefined
  }

  private carryOn(runId: string): void {
    if (this.live.has(runId)) return this.refuse('runBusy')
    const record = this.runs.read(runId)
    if (!record) return this.refuse('runGone')
    if (!finished(record.state)) return this.refuse('runBusy')
    if (!rules.carryOnPoint(record)) return this.refuse('runNotResumable')
    if (!this.hub.executable()) return this.refuse('noClaude')
    const taken = this.runs.reopen(runId)
    if (typeof taken === 'string') return this.refuse(taken)
    this.walk(taken, (engine) => engine.carryOn())
    this.stepQueue()
  }

  private pulse(): void {
    const now = Date.now()
    if (now - this.lastLive >= LIVE_MS) this.sendLive()
    const holders = [...this.live].sort(([a], [b]) => (a < b ? -1 : 1))
    for (const [, holder] of holders) {
      if (now - holder.lastWrite < (holder.dirty ? WRITE_MS : VOUCH_MS)) continue
      holder.lastWrite = now
      this.runs.keep(holder.engine.run, now)
    }
    // One record a beat, taking turns: a record is the whole run.
    const from = Math.max(0, holders.findIndex(([id]) => id > this.lastSent))
    const next = [...holders.slice(from), ...holders.slice(0, from)].find(([, holder]) => holder.dirty)
    if (!next) return
    next[1].dirty = false
    this.lastSent = next[0]
    this.sendRun(next[1].engine.run)
  }

  private ended(run: Run): void {
    const mark = this.markOf(run)
    this.release(run.id)
    this.runs.keep(run)
    if (this.disposed) return
    this.sendRun(run)
    this.sendLive()
    this.announce(mark, run.state === 'done' ? 'finished' : run.state === 'stopped' ? 'stopped' : run.error.trim() || 'stopped on a failure')
    this.sendList()
    // Not from inside the run that has just ended.
    setImmediate(() => { if (!this.disposed) this.safely(() => this.stepQueue()) })
  }

  /** Its name, and what tells it from another run of the same scenario. */
  private markOf(run: Run): string {
    const answer = rules.answerLabel(run.inputs, MARK_CHARS)
    const crowded = [...this.live.values()].filter(({ engine }) => engine.run.scenarioId === run.scenarioId).length > 1
    const started = new Date(run.startedAt).toTimeString().slice(0, 8)
    return `${run.scenarioName} - ${[answer, ...(!answer || crowded ? [started] : [])].filter(Boolean).join(' · ')}`
  }

  // --- The queue -----------------------------------------------------------------------

  private enqueue({ id, scope, inputs, afterSuccess }: { id: string; scope: Scope; inputs: Record<string, string>; afterSuccess: boolean }): void {
    const scenario = this.store.find(id, scope)
    const wrong = this.wrongWith(scenario, inputs)
    if (wrong || !scenario) return this.refuse(wrong)
    const entry: Queued = {
      id: newId(), scenarioId: scenario.id, scope: scenario.scope, scenarioName: scenario.name, inputs: rules.answersFor(scenario, inputs),
      afterSuccess: afterSuccess !== false, addedAt: Date.now(), failure: '',
    }
    if (this.editQueue((queue) => rules.putQueued(queue, entry, this.outcomeOf(queue), Date.now()))) this.stepQueue()
  }

  private editQueue(change: (queue: Queue) => Queue): boolean {
    const written = this.queue.edit(change)
    this.sendQueue()
    if (!written) this.refuse('queueNotWritten')
    return written
  }

  private stepQueue(): void {
    const runId = newId()
    const move = this.queue.claimNext((queue) => this.aheadOf(queue), runId, Date.now())
    if (move.kind === 'wait') return
    this.sendQueue(move.queue)
    if (move.kind === 'hold') return this.announce('Scenario queue', `stopped, ${move.queue.heldName} did not finish. Nothing after it will start.`)
    if (move.kind !== 'start') return
    const { entry } = move
    const refusal = this.launch(entry.scenarioId, entry.scope, entry.inputs, '', runId, true)
    if (!refusal) return
    this.queue.putBack(entry, refusal)
    this.sendQueue()
    this.announce('Scenario queue', `stopped, ${entry.scenarioName} would not start. It is still first in line.`)
  }

  private aheadOf(queue: Queue): rules.Ahead {
    const outcome = this.outcomeOf(queue)
    if (queue.held || queue.waiting.length === 0 || outcome === 'going') return { outcome, going: [] }
    const here = [...this.live.values()].map(({ engine }) => engine.run).filter((run) => run.id !== queue.runId)
    const going = here.length ? here : this.runs.summaries().filter((run) => run.id !== queue.runId && !finished(run.state))
    return { outcome, going: going.map((run) => ({ id: run.id, name: run.scenarioName, startedAt: run.startedAt })) }
  }

  private outcomeOf(queue: Queue): string {
    if (!queue.runId) return 'none'
    if (this.live.has(queue.runId)) return 'going'
    const state = this.runs.read(queue.runId)?.state
    return !state ? 'unknown' : finished(state) ? state : 'going'
  }

  // --- The hours ---------------------------------------------------------------------------

  private schedule(wanted: { scenarioId: string; scope: Scope; scheduleId: string; at: number; repeat: string; weekday: number; inputs: Record<string, string> }): void {
    const scenario = this.store.find(wanted.scenarioId, wanted.scope)
    const wrong = this.wrongWith(scenario, wanted.inputs)
    if (wrong || !scenario) return this.refuse(wrong)
    const hour = { at: clamp(Math.trunc(wanted.at), 0, 24 * 60 - 1), repeat: repeatOf(wanted.repeat), weekday: clamp(Math.trunc(wanted.weekday), 1, 7) }
    const stored = this.schedules.put({
      id: wanted.scheduleId, scenarioId: scenario.id, scope: scenario.scope, ...hour, inputs: rules.answersFor(scenario, wanted.inputs),
      nextAt: rules.nextHour(hour, Date.now()), lastAt: 0, missedAt: 0,
    })
    this.report(stored ? undefined : 'schedulesNotWritten')
  }

  private tickHours(): void {
    const now = Date.now()
    let moved = false
    for (const hour of this.schedules.stored() ?? []) {
      const due = rules.isDue(hour, now)
      if (!due && !rules.isMissed(hour, now)) continue
      // Whoever moves the hour on runs it: another window finds it moved.
      if (!this.schedules.claim(hour, now)) continue
      moved = true
      const busy = [...this.live.values()].some(({ engine }) => engine.run.runFrom === hour.id)
      const ran = due && !busy && !this.launch(hour.scenarioId, hour.scope, hour.inputs, hour.id, newId(), true)
      this.schedules.settle(hour.id, hour.nextAt, now, ran)
    }
    if (moved) this.sendList()
  }

  dispose(): void {
    this.disposed = true
    clearInterval(this.clock)
    for (const child of this.drafts.values()) child.kill()
    this.drafts.clear()
    for (const { engine } of [...this.live.values()]) this.safely(() => engine.stop())
    clearInterval(this.redraw)
  }
}

export const scenarios: MakeFeature = (hub) => new ScenarioDesk(hub)
