import type { Executable } from '../cli'
import type { Json } from '../platform'
import type { Picture } from '../tab'
import { transcriptPath } from '../transcripts'
import * as fence from './fence'
import {
  finished, MAX_STAGE_ITEMS, newStep, shorten, stepBegun, stepOver,
  type Card, type Run, type RunNote, type Scenario, type Stage, type Step,
} from './model'
import {
  afterPass, canPutOff, carryOnPoint, expandList, fillInputs, fillSlots, followClock, listKey, loopsUntilDone, mailMarked, mailWaiting, mailWay,
  noteStamp, passesOf, plan, putOff, readList, RESET_SLACK_MS, retryAt, shownTokens, slotsToFill, UNKNOWN_RESET_MS,
} from './rules'
import { Runner, type RunnerEvents, type ToolRequest } from './runner'
import { addWords, BackgroundWork, isLimitRefusal, limitStop, livePiece, spentBy, TurnEndings } from './stream'
import * as talk from './talk'

/**
 * One run being walked: a head conversation that fills the slots and judges, a card conversation that works, and
 * the phase the two are in. A port of ScenarioEngine.kt with the account moves taken out: here there is one.
 */

export interface EngineOptions {
  exe: Executable
  cwd: string
  defaultModel: string
  defaultEffort: string
  settingSources: string
  bypassAllowed: boolean
  changed(): void
  finished(run: Run): void
  notify(text: string): void
  /** A conversation of the run has got its name. */
  named(conversationId: string): void
  log(text: string): void
}

type Phase = 'opening' | 'list' | 'slots' | 'card' | 'question' | 'verdict' | 'again' | 'blocked' | 'takeover' | 'paused' | 'over'

const HEAD_PHASES: Phase[] = ['opening', 'list', 'slots', 'question', 'verdict', 'again']
const CARD_PHASES: Phase[] = ['card', 'question', 'blocked']
const WAITING_PHASES: Phase[] = ['card', 'blocked', 'paused']

const HOUR_MS = 60 * 60_000
const CARD_CEILING_MS = 3 * HOUR_MS
const HEAD_CEILING_MS = HOUR_MS / 2
const TICK_MS = 30_000
const SWAP_GRACE_MS = 8000
const SAID_CHARS = 1200
const SUMMARY_CHARS = 4000
const NOTE_CHARS = 1200
const TOLD_CHARS = 8000
const TAKE_OVER_CHARS = 400
const DETAIL_CHARS = 2000
const CARRY_ON = 'Carry on from where you stopped.'
const CARD_CARRY_ON = `${CARRY_ON} Helpers you had started in the background did not survive the stop: start again any you still need.`

const ASK_TOOL = 'AskUserQuestion'
/** The head reads; everything that writes is a card's (see fence.ts for the rest of the boundary). */
const WRITERS = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']

const NOBODY_TO_ASK = 'Nobody is here to answer: you are the one who decides in this run. Decide it by the briefing and carry on.'
const NOT_WITHOUT_A_PERSON =
  'This scenario leaves anything its trust does not cover to a person, and nobody is here to grant it. Do what the trust allows, and if the card cannot be finished without this, answer that it is not done.'

const WINDOWS: Record<string, string> = {
  five_hour: '5-hour', seven_day: 'weekly', seven_day_opus: 'weekly Opus', seven_day_sonnet: 'weekly Sonnet', seven_day_overage_included: 'weekly Fable',
}

const title = (text: string): string => (text.trim() ? text : 'Untitled')
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

// --- A card's question -----------------------------------------------------------

const questionsOf = ({ toolName, input }: ToolRequest): Json[] =>
  toolName === ASK_TOOL && Array.isArray(input['questions']) ? input['questions'].filter((one) => one && typeof one === 'object') : []
const labelsOf = (question: Json | undefined): string[] =>
  (Array.isArray(question?.['options']) ? question['options'] : []).map((one: Json) => text(one?.['label'])).filter(Boolean)

export const questionTitle = (request: ToolRequest): string =>
  request.toolName === ASK_TOOL
    ? text(questionsOf(request)[0]?.['question'])
    : text(request.input['command']) || text(request.input['url']) || text(request.input['file_path']) || request.toolName

export const questionOptions = (request: ToolRequest): string[] => labelsOf(questionsOf(request)[0])

/** What was said, as the answers the question tool waits for; nothing for a question of another kind. */
export const questionAnswers = (request: ToolRequest, words: string): Json | undefined => {
  const said = words.trim()
  const chosen = (question: Json): string => {
    const labels = labelsOf(question)
    return labels.find((label) => label.toLowerCase() === said.toLowerCase()) ?? labels.find((label) => said.toLowerCase().includes(label.toLowerCase())) ?? said
  }
  const answers = Object.fromEntries(questionsOf(request).filter((one) => text(one['question'])).map((one) => [one['question'], chosen(one)]))
  return Object.keys(answers).length ? { answers } : undefined
}

export class ScenarioEngine {
  run: Run
  private readonly scenario: Scenario
  private head: Runner | undefined
  private card: Runner | undefined
  private phase: Phase = 'opening'
  private resumeTo: Phase = 'opening'
  private at = 0
  private nudges = 0
  private tookOver = false
  /** The head is doing a card's work and has a card's trust. */
  private unfenced = false
  private pendingHead = ''
  private headAskedAt = 0
  private reasked = false
  private headTalking = false
  private questions: ToolRequest[] = []
  private deciding = ''
  private readonly headTurn = new TurnEndings()
  private readonly cardTurn = new TurnEndings()
  private headCost = 0
  private cardCost = 0
  private helpers = new BackgroundWork()
  private heldEndings: string[] = []
  private judged: string[] = []
  private cardWaits = false
  private cardTurnEnded = false
  // The person's words to the main thread.
  private answeringPerson = false
  private personAskedAt = 0
  private carrying: number[] = []
  private carryingImages = new Map<number, Picture[]>()
  private readonly toldImages = new Map<number, Picture[]>()
  private deferred = false
  private forCardOnResume = ''
  // A usage limit being waited out.
  private lastStop: { window: string; resetsAt?: number } | undefined
  private refusedUntil = 0
  private restingOnLimit = false
  private restClock: NodeJS.Timeout | undefined
  private mailClock: NodeJS.Timeout | undefined
  private pendingSwap: { thenResume: boolean } | undefined
  private swapClock: NodeJS.Timeout | undefined
  private cardStartsOver = false
  private clock: NodeJS.Timeout | undefined
  private cardStartedAt = 0
  private pausedAt = 0
  private pausedFor = 0

  constructor(start: Run, private readonly options: EngineOptions) {
    this.run = start
    this.scenario = start.snapshot
  }

  private enter(phase: Phase): void {
    this.phase = phase
    this.run = followClock(this.run, phase === 'paused' || phase === 'blocked', this.at, Date.now())
  }

  private get step(): Step | undefined {
    return this.run.steps[this.at]
  }

  private stageOf(step: Step): Stage | undefined {
    return this.scenario.stages.find((stage) => stage.id === step.stageId)
  }

  private cardOf(step: Step): Card | undefined {
    return this.stageOf(step)?.cards.find((card) => card.id === step.cardId)
  }

  private edit(change: Partial<Run>): void {
    this.run = { ...this.run, ...change }
  }

  private editStep(key: string, change: Partial<Step> | ((step: Step) => Partial<Step>)): void {
    this.edit({ steps: this.run.steps.map((step) => (step.key === key ? { ...step, ...(typeof change === 'function' ? change(step) : change) } : step)) })
  }

  private changed(): void {
    this.options.changed()
  }

  // --- Beginning -------------------------------------------------------------

  begin(): void {
    const steps = plan(this.scenario)
    this.edit({ steps, total: steps.length, state: 'running' })
    this.head = this.openHead()
    this.enter('opening')
    this.watchTheClock()
    this.askHead(talk.opening(this.scenario, this.options.cwd, this.run.inputs, steps.length))
    this.changed()
  }

  /** Picks an ended run up where it stopped, in the conversations it left. */
  carryOn(): void {
    const point = carryOnPoint(this.run)
    if (!point) return
    const now = Date.now()
    const cut = this.run.steps[point.at]
    const words = cut?.verdictReason.trim() ? `${CARD_CARRY_ON} The main thread judged it not done yet: ${cut.verdictReason}` : CARD_CARRY_ON
    const headWasFinishing = point.begun && Boolean(cut?.takeOver)
    const gap = this.run.finishedAt > 0 ? Math.max(0, now - this.run.finishedAt) : 0
    const pastTheGap = (step: Step): Step =>
      !cut || step.stageId !== cut.stageId || step.startedAt === 0
        ? step
        : { ...step, startedAt: step.startedAt + gap, finishedAt: step.finishedAt > 0 ? step.finishedAt + gap : 0 }
    this.edit({
      state: 'running', finishedAt: 0, failure: '', error: '', question: null, limit: null, answering: false, idle: this.run.idle + gap,
      steps: this.run.steps.map((step, index): Step => {
        if (index < point.at) return pastTheGap(step)
        if (index === point.at && point.begun) {
          return {
            ...pastTheGap(step), state: 'waiting', finishedAt: 0, failure: '', error: '', said: '', verdict: '', verdictReason: '',
            takeOver: headWasFinishing ? step.takeOver ?? '' : '',
          }
        }
        return newStep({ key: step.key, cardId: step.cardId, stageId: step.stageId, pass: step.pass, title: step.title, item: step.item ?? null })
      }),
    })
    this.headCost = Math.max(0, this.run.cost - this.run.steps.reduce((sum, step) => sum + step.cost, 0))
    this.unfenced = headWasFinishing
    this.tookOver = headWasFinishing
    this.head = this.openHead(this.run.headConversationId)
    this.watchTheClock()
    this.at = point.at
    const step = this.step
    const definition = step && this.cardOf(step)
    if (headWasFinishing && step) {
      this.editStep(step.key, { state: 'running' })
      this.enter('takeover')
      this.startCardClock()
      this.askHead(talk.TAKE_OVER_CARRY_ON)
    } else if (point.begun && step && definition && step.conversationId) {
      this.cardCost = step.cost
      this.freshCardTurn()
      this.editStep(step.key, { state: 'running' })
      this.card = this.openCard(step, definition, step.conversationId)
      this.enter('card')
      this.startCardClock()
      this.card.sendPrompt(words)
    } else if (point.begun) this.beginStep()
    else if (this.at === 0) {
      this.enter('opening')
      this.askHead(talk.opening(this.scenario, this.options.cwd, this.run.inputs, this.run.steps.length))
    } else {
      this.at -= 1
      this.nextStep()
    }
    this.changed()
    this.deliverTold()
  }

  // --- The two conversations ---------------------------------------------------

  private openHead(resume = ''): Runner {
    const { head } = this.scenario
    return this.open({
      model: head.model.trim() || this.options.defaultModel,
      effort: head.effort.trim() || this.options.defaultEffort,
      mode: this.unfenced ? head.permissionMode.trim() || 'default' : 'default',
      briefing: this.unfenced ? talk.TAKE_OVER_BRIEFING : talk.HEAD_BRIEFING,
      without: this.unfenced ? [] : WRITERS,
      resume,
    }, (self) => ({
      line: (event) => this.onHeadLine(event),
      permission: (request) => {
        const verdict = this.unfenced ? this.takeOverTrust(request) : fence.judge(request.toolName, request.input)
        self().answerPermission(request.requestId, verdict.ok, verdict.why)
      },
      withdrawn: () => {},
      error: (message) => this.onSessionError(true, message),
      crashed: () => this.onCrashed(true),
      turnEnded: (stale) => this.onHeadTurnEnded(stale),
      turnStarted: () => {},
    }), () => this.head)
  }

  private openCard(step: Step, definition: Card, resume = ''): Runner {
    const work = new BackgroundWork()
    this.helpers = work
    const { head } = this.scenario
    return this.open({
      model: definition.model.trim() || head.model.trim() || this.options.defaultModel,
      effort: definition.effort.trim() || head.effort.trim() || this.options.defaultEffort,
      mode: definition.permissionMode.trim() || head.permissionMode.trim() || 'default',
      briefing: talk.cardBriefing(step.item?.again ?? ''),
      without: [],
      resume,
    }, () => ({
      line: (event) => {
        work.read(event)
        this.onCardLine(step.key, event)
      },
      permission: (request) => this.onCardQuestion(request),
      withdrawn: (id) => this.onQuestionWithdrawn(id),
      error: (message) => this.onSessionError(false, message),
      crashed: () => this.onCrashed(false),
      turnEnded: (stale) => {
        // An interrupted turn's end closes nothing once the run has gone on.
        if (!stale || this.phase === 'paused') this.closeCardTurn()
        this.trySwap()
      },
      turnStarted: () => this.onCardTurnStarted(),
    }), () => this.card)
  }

  private open(
    launch: { model: string; effort: string; mode: string; briefing: string; without: string[]; resume: string },
    make: (self: () => Runner) => Omit<RunnerEvents, 'diagnostic'>,
    current: () => Runner | undefined,
  ): Runner {
    const { exe, cwd, settingSources, bypassAllowed, log } = this.options
    const bypass = launch.mode === 'bypassPermissions'
    const heard = make(() => runner)
    // Whatever a conversation says after it was replaced is nobody's business.
    const ours = <T extends unknown[]>(work: (...args: T) => void) => (...args: T): void => { if (current() === runner && this.phase !== 'over') work(...args) }
    const runner: Runner = new Runner({
      exe, cwd, settingSources, ...launch,
      mode: bypass && !bypassAllowed ? 'default' : launch.mode,
      bypassAllowed: bypass && bypassAllowed,
    }, {
      line: ours(heard.line), permission: ours(heard.permission), withdrawn: ours(heard.withdrawn), error: ours(heard.error),
      crashed: ours(heard.crashed), turnEnded: ours(heard.turnEnded), turnStarted: ours(heard.turnStarted),
      diagnostic: (line) => log(`scenario: ${line}`),
    })
    return runner
  }

  private takeOverTrust(request: ToolRequest): fence.Verdict {
    if (request.toolName === ASK_TOOL) return { ok: false, why: NOBODY_TO_ASK }
    if (this.scenario.head.onQuestion === 'stop') return { ok: false, why: NOT_WITHOUT_A_PERSON }
    return { ok: true, why: '' }
  }

  private onHeadLine(event: Json): void {
    this.noticeLimit(event, true)
    this.headTurn.read(event)
    if (event['type'] === 'result') this.headCost = this.spend(event, this.headCost)
    const piece = livePiece(event)
    const step = this.step
    if (piece !== undefined && this.phase === 'takeover' && step) {
      this.editStep(step.key, { said: addWords(step.said, piece, SAID_CHARS) })
      this.changed()
    }
    this.rememberNames()
  }

  private onCardLine(key: string, event: Json): void {
    this.noticeLimit(event, false)
    this.cardTurn.read(event)
    if (event['type'] === 'result') this.cardCost = this.spend(event, this.cardCost, key)
    const piece = livePiece(event)
    if (piece !== undefined) {
      if (this.phase === 'card') this.editStep(key, (step) => ({ said: addWords(step.said, piece, SAID_CHARS) }))
      this.changed()
    }
    this.rememberNames()
  }

  /** A process reports the running total of its conversation, and a fresh process starts it over. */
  private spend(result: Json, before: number, key?: string): number {
    const { total, tokens } = spentBy(result)
    const spent = total === undefined ? 0 : total < before ? total : total - before
    this.edit({ cost: this.run.cost + spent, tokens: this.run.tokens + tokens })
    if (key) this.editStep(key, (step) => ({ cost: step.cost + spent, tokens: step.tokens + tokens }))
    return total ?? before
  }

  private rememberNames(): void {
    const head = this.head?.conversationId
    if (head && head !== this.run.headConversationId) {
      this.edit({ headConversationId: head })
      this.options.named(head)
    }
    const card = this.card?.conversationId
    const step = this.step
    if (card && step && step.conversationId !== card) {
      this.editStep(step.key, { conversationId: card })
      this.options.named(card)
    }
  }

  // --- Asking the head ---------------------------------------------------------

  private askHead(words: string): void {
    this.reasked = false
    this.askAgain(words)
  }

  private askAgain(words: string): void {
    this.pendingHead = words
    this.deferred = this.answeringPerson
    if (this.deferred) {
      this.headAskedAt = 0
      return
    }
    if (!this.head) return
    this.headAskedAt = Date.now()
    this.headTurn.clear()
    const told = mailWaiting(this.run.notes)
    const stamps = told.map((note) => note.at)
    if (told.length) this.edit({ notes: mailMarked(this.run.notes, stamps, Date.now()) })
    this.headTalking = true
    const said = told.length ? talk.withTold(told.map((note) => note.text), words) : words
    if (this.head.sendPrompt(said, stamps.flatMap((at) => this.toldImages.get(at) ?? []))) stamps.forEach((at) => this.toldImages.delete(at))
    else this.edit({ notes: mailMarked(this.run.notes, stamps, 0) })
  }

  private onHeadTurnEnded(stale: boolean): void {
    if (stale) {
      this.headTalking = false
      this.deliverTold()
    } else this.closeHeadTurn()
    this.trySwap()
  }

  private closeHeadTurn(): void {
    this.headTalking = false
    if (this.answeringPerson) return this.heardBack()
    if (this.phase !== 'takeover' && !HEAD_PHASES.includes(this.phase)) return this.deliverTold()
    const reply = talk.readReply(this.headTurn.last)
    if (reply.words.trim()) this.note(reply.words, this.boardKey())
    const { body } = reply
    if (!body) {
      if (this.reasked) return this.end('failed', 'noVerdict', 'the head never answered with an object')
      this.reasked = true
      return this.askAgain(talk.NO_OBJECT)
    }
    this.pendingHead = ''
    this.headAskedAt = 0
    switch (this.phase) {
      case 'opening': this.beginStep(); break
      case 'list': this.takeList(body); break
      case 'slots': this.startCard(body); break
      case 'question': this.answerCardQuestion(body); break
      case 'verdict': this.takeVerdict(body); break
      case 'again': this.takeAnotherPass(body); break
      case 'takeover': this.takeOverVerdict(body); break
    }
    this.changed()
    this.deliverTold()
  }

  private note(words: string, stepKey: string, relayed = ''): void {
    const note: RunNote = {
      at: noteStamp(this.run.notes, Date.now()), stepKey, text: shorten(words, NOTE_CHARS), who: '', deliveredAt: 0, relayed: shorten(relayed, NOTE_CHARS),
    }
    this.edit({ notes: [...this.run.notes, note] })
  }

  /** What the run stands at: a card, a stage's list, or nothing yet. */
  private boardKey(): string {
    const standing = this.phase === 'paused' ? this.resumeTo : this.phase
    if (standing === 'opening' || !this.step) return ''
    return standing === 'list' ? listKey(this.step.stageId) : this.step.key
  }

  // --- The person's words to the head --------------------------------------------

  tell(raw: string, images: Picture[], tokens: unknown): boolean {
    const words = raw.trim()
    if (this.phase === 'over' || (!words && images.length === 0)) return false
    const at = noteStamp(this.run.notes, Date.now())
    if (images.length) this.toldImages.set(at, images)
    const note: RunNote = { at, stepKey: this.boardKey(), text: shorten(words, TOLD_CHARS), who: 'person', deliveredAt: 0, relayed: '', tokens: shownTokens(tokens) }
    this.edit({ notes: [...this.run.notes, note] })
    this.deliverTold()
    this.changed()
    return true
  }

  private deliverTold(): void {
    if (this.phase === 'over' || this.settling() || this.refusedUntil > Date.now() || !this.head) return
    const told = mailWaiting(this.run.notes)
    if (told.length === 0) return
    const stamps = told.map((note) => note.at)
    const words = told.map((note) => note.text)
    const images = new Map(stamps.flatMap((at) => (this.toldImages.has(at) ? [[at, this.toldImages.get(at)!] as const] : [])))
    const pictures = [...images.values()].flat()
    const way = mailWay({
      turnOpen: this.headTalking, answeringPerson: this.answeringPerson, doingCardWork: this.phase === 'takeover', waitingOnOthers: WAITING_PHASES.includes(this.phase),
    })
    if (way === 'later') return
    const prompt = way === 'now' ? talk.toldRequest(words, this.situation(), this.canPassOn()) : talk.toldMidWork(words)
    if (way === 'now') this.headTurn.clear()
    if (!this.head.sendPrompt(prompt, pictures)) return
    this.edit({ notes: mailMarked(this.run.notes, stamps, Date.now()) })
    stamps.forEach((at) => this.toldImages.delete(at))
    if (way === 'now') {
      this.edit({ answering: true })
      this.carrying = stamps
      this.carryingImages = images
      this.answeringPerson = true
      this.personAskedAt = Date.now()
      this.headTalking = true
    }
    this.changed()
  }

  private heardBack(): void {
    this.forgetCarried()
    const reply = talk.readReply(this.headTurn.last)
    const words = reply.body ? talk.said(reply.body, 'toCard').trim() : ''
    const passed = words ? this.passOn(words) : ''
    if (reply.words.trim() || passed) this.note(reply.words, this.boardKey(), passed)
    this.edit({ answering: false })
    if (this.deferred && (HEAD_PHASES.includes(this.phase) || this.phase === 'takeover') && this.pendingHead.trim()) this.askAgain(this.pendingHead)
    else {
      if (this.phase !== 'paused') this.deferred = false
      this.deliverTold()
    }
    this.changed()
  }

  private forgetCarried(): void {
    this.answeringPerson = false
    this.personAskedAt = 0
    this.carrying = []
    this.carryingImages = new Map()
  }

  /** The head's turn with them will not be answered: they wait for the next one. */
  private takeBackTheirWords(): void {
    if (!this.answeringPerson) return
    this.edit({ notes: mailMarked(this.run.notes, this.carrying, 0), answering: false })
    for (const [at, images] of this.carryingImages) this.toldImages.set(at, images)
    this.forgetCarried()
  }

  private passOn(words: string): string {
    if (!this.card) return ''
    if (CARD_PHASES.includes(this.phase)) {
      this.card.sendPrompt(talk.relayed(words))
      return words
    }
    if (!this.canPassOn()) return ''
    this.forCardOnResume = [this.forCardOnResume, talk.relayed(words)].filter(Boolean).join('\n\n')
    return words
  }

  private canPassOn(): boolean {
    return Boolean(this.card) && CARD_PHASES.includes(this.phase === 'paused' ? this.resumeTo : this.phase)
  }

  private situation(): string {
    const { step } = this
    const named = step && `card ${this.at + 1} of ${this.run.total}, "${title(step.title)}"`
    const where = ((): string | undefined => {
      switch (this.phase === 'paused' ? this.resumeTo : this.phase) {
        case 'opening': return 'The run has only just begun: no card has been handed to you yet.'
        case 'list': return step && `The run is going: the stage "${title(this.stageOf(step)?.title ?? '')}" has begun, and you are being asked for its list.`
        case 'card': return named && `The run is going: ${named} is at work right now.`
        case 'blocked': return named && `The run is going: ${named} has stopped on a question, and it waits for the person to answer it.`
        case 'takeover': return named && `You were finishing ${named} yourself.`
        default: return named && `The run is going: it stands at ${named}.`
      }
    })() ?? 'The run is going.'
    return this.phase === 'paused'
      ? `${where} The person has paused the run: nothing is working until they resume it, and nothing about a card is asked of you meanwhile.`
      : where
  }

  // --- The steps -----------------------------------------------------------------

  private beginStep(): void {
    const { step } = this
    if (!step) return this.end('done')
    const stage = this.stageOf(step)
    const definition = this.cardOf(step)
    if (!stage || !definition) return this.endMisplaced()
    if (stage.each && !step.item) return this.askForList(stage, step)
    this.nudges = 0
    this.tookOver = false
    this.freshCardTurn()
    this.cardCost = 0
    this.editStep(step.key, { state: 'judging', startedAt: Date.now(), title: definition.title.trim() ? definition.title : step.title })
    this.enter('slots')
    this.askHead(talk.handover({
      stage, card: definition, index: this.at + 1, total: this.run.total, pass: step.pass, passes: passesOf(stage),
      prompt: fillSlots(fillInputs(definition.prompt, this.run.inputs), this.itemSlot(stage, step)),
      retries: this.scenario.head.retries, handsOver: this.scenario.head.onGiveUp === 'head', item: step.item ?? null,
    }))
    this.changed()
  }

  private itemSlot(stage: Stage, step: Step): Record<string, string> {
    return stage.each && step.item ? { [stage.each.name]: step.item.value } : {}
  }

  private askForList(stage: Stage, step: Step): void {
    this.editStep(step.key, { state: 'judging', startedAt: Date.now() })
    this.enter('list')
    const each = { ...stage.each!, description: fillInputs(stage.each!.description, this.run.inputs) }
    this.askHead(talk.listRequest(
      stage, each, this.scenario.stages.indexOf(stage) + 1, this.scenario.stages.length,
      stage.cards.map((card) => [card, fillInputs(card.prompt, this.run.inputs)]),
    ))
    this.changed()
  }

  private takeList(body: Json): void {
    const { step } = this
    const stage = step && this.stageOf(step)
    if (!step || !stage) return
    const named = `the stage "${title(stage.title)}"`
    const fail = (failure: string, error: string): void => {
      this.editStep(step.key, { failure })
      this.end('failed', failure, error)
    }
    const again = (what: string): void => {
      if (this.reasked) return fail('noVerdict', `the head would not give the list of ${named}`)
      this.reasked = true
      this.askAgain(`${what} Answer again with the whole \`items\` list, every item an object with a \`value\` to write into the prompts and a \`label\` for the screen.`)
    }
    const reading = readList(body)
    if (reading.kind === 'tooLong') return fail('longList', `the list of ${named} has ${reading.count} items, and a stage takes at most ${MAX_STAGE_ITEMS}`)
    if (reading.kind === 'unusable') return again(`Item ${reading.places.join(', ')} of the list had no value to write into the prompts.`)
    if (reading.kind === 'missing') return again('No list came back.')
    const steps = expandList(this.run.steps, stage, reading.items, Date.now())
    this.edit({ steps, total: steps.length })
    if (reading.items.length === 0) this.at = afterPass(steps, this.at)
    this.beginStep()
  }

  private startCard(body: Json): void {
    const { step } = this
    const stage = step && this.stageOf(step)
    const definition = step && this.cardOf(step)
    if (!step || !stage || !definition) return
    const given: Json = body['slots'] && typeof body['slots'] === 'object' && !Array.isArray(body['slots']) ? body['slots'] : {}
    const filled = Object.fromEntries(slotsToFill(stage, definition).map(({ name }) => [name, talk.said(given, name)]))
    const missing = Object.keys(filled).filter((name) => !filled[name]!.trim())
    if (missing.length) {
      if (this.reasked) return this.end('failed', 'noVerdict', `the head would not fill: ${missing.join(', ')}`)
      this.reasked = true
      return this.askAgain(`No value came back for: ${missing.join(', ')}. Every slot has to be filled before the card can start. Answer again with the whole \`slots\` object.`)
    }
    const slots = { ...this.itemSlot(stage, step), ...filled }
    const prompt = fillSlots(fillInputs(definition.prompt, this.run.inputs), slots)
    this.editStep(step.key, { slots, prompt, state: 'running', said: '' })
    this.card = this.openCard(step, definition)
    this.enter('card')
    this.startCardClock()
    this.card.sendPrompt(prompt)
  }

  private closeCardTurn(): void {
    const standing = this.phase === 'paused' ? this.resumeTo : this.phase
    if (standing === 'question' || standing === 'blocked') {
      this.cardTurnEnded = true
      this.holdWhileHelpersWork()
    } else if (this.phase === 'card') this.turnOver()
  }

  /** The card is at work again by itself: what it had said is the beginning of what it will have said. */
  private onCardTurnStarted(): void {
    switch (this.phase) {
      case 'card': this.cardWaits = false; return
      case 'verdict': {
        if (this.answeringPerson) this.deferred = false
        else this.head?.interrupt()
        this.pendingHead = ''
        this.headAskedAt = 0
        this.heldEndings.push(...this.judged)
        this.judged = []
        this.cardTurn.clear()
        this.enter('card')
        if (this.step) this.editStep(this.step.key, { state: 'running' })
        return this.changed()
      }
      case 'question': case 'blocked': return this.cardIsBack()
      case 'paused':
        if (this.resumeTo === 'card' || this.resumeTo === 'verdict') {
          this.card?.interrupt()
          if (this.resumeTo === 'verdict') {
            this.pendingHead = ''
            this.headAskedAt = 0
            this.deferred = false
          }
          this.resumeTo = 'card'
        } else if ((this.resumeTo === 'question' || this.resumeTo === 'blocked') && this.cardTurnEnded) {
          this.cardIsBack()
          this.card?.interrupt()
        }
    }
  }

  private cardIsBack(): void {
    if (!this.cardTurnEnded) return
    this.cardTurnEnded = false
    this.heldEndings.push(...this.cardTurn.last)
    this.cardTurn.clear()
  }

  private freshCardTurn(): void {
    this.cardTurn.clear()
    this.heldEndings = []
    this.judged = []
    this.cardWaits = false
    this.cardTurnEnded = false
  }

  private holdWhileHelpersWork(): boolean {
    if (!this.helpers.busy()) return false
    this.heldEndings.push(...this.cardTurn.last)
    this.cardTurn.clear()
    return true
  }

  private turnOver(): void {
    if (!this.holdWhileHelpersWork()) return this.judgeTheCard()
    this.cardTurnEnded = false
    this.cardWaits = true
    if (this.phase === 'card') return
    this.enter('card')
    this.edit({ state: 'running' })
    if (this.step) this.editStep(this.step.key, { state: 'running' })
  }

  private judgeTheCard(overdue = false): void {
    const { step } = this
    const definition = step && this.cardOf(step)
    if (!step || !definition) return
    this.cardTurnEnded = false
    this.cardWaits = false
    const waited = this.heldEndings.length > 0
    const endings = [...this.heldEndings, ...this.cardTurn.last]
    this.heldEndings = []
    this.judged = endings
    const answer = endings.join('\n\n')
    this.editStep(step.key, { state: 'judging', said: '', summary: shorten(answer, SUMMARY_CHARS) })
    this.enter('verdict')
    this.askHead(talk.verdictRequest({
      card: definition, endings, waited, overdue, ok: Boolean(answer.trim()), nudgesLeft: Math.max(0, this.scenario.head.retries - this.nudges),
      handsOver: this.canTakeOver(), putOff: canPutOff(step),
    }))
    this.changed()
  }

  private takeVerdict(body: Json): void {
    const { step } = this
    if (!step) return
    const retry = talk.said(body, 'retry'), reason = talk.said(body, 'reason'), later = talk.said(body, 'later')
    const { retries } = this.scenario.head
    if (retry.trim() && this.nudges < retries) {
      this.nudges += 1
      this.editStep(step.key, { state: 'running', nudges: [...step.nudges, retry], said: '' })
      this.enter('card')
      this.startCardClock()
      this.freshCardTurn()
      this.card?.sendPrompt(retry)
      return
    }
    if (later.trim()) {
      if (canPutOff(step)) return this.putItemOff(step, later, body)
      if (!this.reasked) {
        this.reasked = true
        return this.askAgain('This card cannot be put off: only the first go at an item of a list can. Answer with `{"done": true}` or `{"done": false}`, and a `reason`.')
      }
    }
    const done = talk.flag(body, 'done') ?? (!retry.trim() && !later.trim())
    if (!done && !talk.flag(body, 'stop') && this.canTakeOver()) return this.takeOver(step, reason.trim() ? reason : 'the main thread judged it not done')
    const failure = done ? '' : this.nudges >= retries && retries > 0 ? 'retries' : 'undone'
    this.closeCard()
    this.editStep(step.key, {
      state: done ? 'done' : 'failed', verdict: done ? 'done' : 'undone', verdictReason: reason, handoff: talk.said(body, 'handoff'),
      finishedAt: Date.now(), failure, error: done ? '' : reason,
    })
    if (!done) return this.end('failed', failure, `${step.title}: ${reason.trim() || 'not done'}`)
    this.nextStep()
  }

  private putItemOff(step: Step, reason: string, body: Json): void {
    this.closeCard()
    const now = Date.now()
    this.editStep(step.key, { state: 'done', verdict: 'later', verdictReason: reason, handoff: talk.said(body, 'handoff'), finishedAt: now })
    const steps = putOff(this.run.steps, this.at, shorten(reason, talk.AGAIN_CHARS), now)
    this.edit({ steps, total: steps.length })
    this.at = afterPass(steps, this.at)
    this.beginStep()
  }

  private nextStep(): void {
    const ended = this.step
    if (!ended) return this.end('done')
    const next = this.run.steps[this.at + 1]
    const stage = this.stageOf(ended)
    // The pass has ended and the stage has another one written down.
    if (stage && loopsUntilDone(stage) && next?.stageId === ended.stageId && next.pass > ended.pass) {
      this.enter('again')
      return this.askHead(talk.anotherPassRequest(stage, ended.pass, passesOf(stage)))
    }
    this.at += 1
    this.beginStep()
  }

  private takeAnotherPass(body: Json): void {
    const here = this.step
    this.at += 1
    if (here && !talk.flag(body, 'again')) {
      while (this.step?.stageId === here.stageId) {
        this.editStep(this.step.key, { state: 'skipped', finishedAt: Date.now() })
        this.at += 1
      }
    }
    this.beginStep()
  }

  // --- The head finishing a card itself --------------------------------------------

  private canTakeOver(): boolean {
    return this.scenario.head.onGiveUp === 'head' && !this.tookOver && Boolean(this.run.headConversationId)
  }

  private takeOver(step: Step, why: string, said?: string): void {
    const definition = this.cardOf(step)
    if (!definition) return this.endMisplaced()
    this.tookOver = true
    this.closeCard()
    this.questions = []
    this.deciding = ''
    this.cardTurnEnded = false
    this.edit({ state: 'running', question: null })
    this.editStep(step.key, { state: 'running', takeOver: shorten(why, TAKE_OVER_CHARS), said: '', verdict: '', verdictReason: '' })
    this.raiseHead(true)
    this.enter('takeover')
    this.startCardClock()
    this.askHead(talk.takeOverRequest(
      definition, step.prompt.trim() ? step.prompt : fillInputs(definition.prompt, this.run.inputs), why,
      said === undefined ? undefined : shorten(said, SUMMARY_CHARS),
      step.conversationId ? transcriptPath(this.options.cwd, step.conversationId) : undefined,
    ))
    this.changed()
  }

  private takeOverVerdict(body: Json): void {
    const { step } = this
    if (!step) return
    const done = talk.flag(body, 'done') ?? false
    const reason = talk.said(body, 'reason')
    this.editStep(step.key, {
      state: done ? 'done' : 'failed', verdict: done ? 'done' : 'undone', verdictReason: reason, handoff: talk.said(body, 'handoff'),
      finishedAt: Date.now(), failure: done ? '' : 'headGaveUp', error: done ? '' : reason, said: '',
    })
    if (!done) return this.end('failed', 'headGaveUp', `${step.title}: ${reason.trim() || 'not done'}`)
    this.raiseHead(false)
    this.nextStep()
  }

  /** A process of its own for each trust: what it may do is settled when it starts. */
  private raiseHead(takingOver: boolean): void {
    this.head?.stop()
    this.unfenced = takingOver
    const id = this.run.headConversationId
    this.head = this.openHead(id && transcriptPath(this.options.cwd, id) ? id : '')
    this.takeBackTheirWords()
    this.headTalking = false
    this.deferred = false
  }

  // --- A card's questions ------------------------------------------------------------

  private onCardQuestion(request: ToolRequest): void {
    const { step } = this
    if (this.phase === 'takeover' || !step) return
    this.questions.push(request)
    if (this.phase === 'paused') return
    this.editStep(step.key, { state: 'asking' })
    if (this.questions.length > 1) return this.changed()
    this.putQuestion(step, request)
  }

  private putQuestion(step: Step, request: ToolRequest): void {
    if (this.scenario.head.onQuestion === 'stop') {
      this.hold()
      this.enter('blocked')
      this.edit({ state: 'blocked' })
      this.standOn(step, request)
      return this.changed()
    }
    this.deciding = request.requestId
    this.enter('question')
    this.askHead(talk.questionRequest(questionTitle(request), request.toolName, shorten(JSON.stringify(request.input), DETAIL_CHARS), questionOptions(request)))
    this.changed()
  }

  private standOn(step: Step, request: ToolRequest): void {
    const asked = questionTitle(request)
    this.editStep(step.key, { state: 'asking' })
    this.edit({
      question: {
        stepKey: step.key, title: asked, tool: request.toolName, detail: shorten(JSON.stringify(request.input), DETAIL_CHARS),
        options: questionOptions(request), askedAt: Date.now(),
      },
    })
    this.options.notify(`${step.title}: ${asked || request.toolName}`)
  }

  private afterQuestion(): void {
    const { step } = this
    if (this.cardTurnEnded) {
      this.questions = []
      this.deciding = ''
      if (this.phase === 'blocked') this.release()
      this.edit({ question: null })
      return this.turnOver()
    }
    const next = this.questions[0]
    if (next && step) return this.putQuestion(step, next)
    if (this.phase === 'blocked') this.release()
    this.enter('card')
    this.edit({ state: 'running', question: null })
    if (step) this.editStep(step.key, { state: 'running' })
  }

  private onQuestionWithdrawn(id: string): void {
    const current = this.questions[0]?.requestId === id
    this.questions = this.questions.filter((one) => one.requestId !== id)
    if (!current) return
    if (this.deciding === id) this.deciding = ''
    if (this.phase === 'blocked') {
      this.afterQuestion()
      return this.changed()
    }
    if (this.phase !== 'paused' || (this.resumeTo !== 'blocked' && this.resumeTo !== 'question')) return
    this.nextQuestionOnPause()
  }

  private nextQuestionOnPause(): void {
    const next = this.questions[0]
    if (!next) {
      this.resumeTo = 'card'
      this.edit({ question: null })
    } else if (this.resumeTo === 'blocked' && this.step) this.standOn(this.step, next)
    this.changed()
  }

  private answerCardQuestion(body: Json): void {
    const request = this.questions[0]
    if (!request || request.requestId !== this.deciding) return this.afterQuestion()
    this.questions.shift()
    this.deciding = ''
    this.afterQuestion()
    this.writeAnswer(request, talk.flag(body, 'allow') ?? false, talk.said(body, 'answer'))
  }

  /** The person's answer, to a scenario that leaves questions to them. */
  answer(allow: boolean, words: string): void {
    const request = this.questions[0]
    const paused = this.phase === 'paused' && this.resumeTo === 'blocked'
    if (!request || (this.phase !== 'blocked' && !paused)) return
    this.questions.shift()
    this.edit({ question: null })
    this.writeAnswer(request, allow, words)
    if (paused) return this.nextQuestionOnPause()
    this.afterQuestion()
    this.changed()
  }

  private writeAnswer(request: ToolRequest, allow: boolean, words: string): void {
    const extra = questionAnswers(request, words)
    this.card?.answerPermission(request.requestId, allow || extra !== undefined, words, extra)
  }

  // --- Pause, resume, stop -------------------------------------------------------------

  pause(): void {
    if (this.phase === 'over') return
    if (this.phase === 'paused') {
      if (!this.restingOnLimit && !this.pendingSwap?.thenResume) return
      this.stopResting()
      if (this.pendingSwap) this.pendingSwap.thenResume = false
      this.windMailClock()
      return this.changed()
    }
    this.halt()
    this.changed()
    this.deliverTold()
  }

  private halt(): void {
    this.hold()
    if (!this.answeringPerson) this.head?.interrupt()
    if (this.phase === 'card') this.card?.interrupt()
    this.resumeTo = this.phase
    this.enter('paused')
    this.edit({ state: 'paused', steps: this.run.steps.map((step) => (stepOver(step.state) || step.state === 'waiting' ? step : { ...step, state: 'paused' })) })
  }

  resume(): void {
    if (this.phase !== 'paused') return
    if (this.pendingSwap) {
      this.pendingSwap.thenResume = true
      return
    }
    this.stopResting()
    this.carryOnFromPause()
  }

  private carryOnFromPause(): void {
    if (this.phase !== 'paused') return
    const { step } = this
    const waiting = this.resumeTo === 'card' ? this.questions[0] : undefined
    if (waiting && step) {
      if (this.scenario.head.onQuestion !== 'stop') this.release()
      this.edit({ state: 'running' })
      this.editStep(step.key, { state: 'asking' })
      this.putQuestion(step, waiting)
      this.passOnWhatWaited()
      return this.deliverTold()
    }
    if (this.resumeTo !== 'blocked') this.release()
    const phase = this.resumeTo
    this.enter(phase)
    this.edit({ state: phase === 'blocked' ? 'blocked' : 'running' })
    const mark = (state: Step['state']): void => { if (step) this.editStep(step.key, { state }) }
    switch (phase) {
      case 'card': {
        mark('running')
        this.startCardClock()
        this.freshCardTurn()
        const words = (this.cardStartsOver && step?.prompt.trim()) || CARD_CARRY_ON
        if (this.card?.sendPrompt([words, this.forCardOnResume].filter(Boolean).join('\n\n'))) {
          this.cardStartsOver = false
          this.forCardOnResume = ''
        }
        break
      }
      case 'blocked': mark('asking'); break
      case 'takeover':
        mark('running')
        this.startCardClock()
        this.askAgain(talk.TAKE_OVER_CARRY_ON)
        break
      default:
        // Before the first answer nothing has begun, and the step that stands first is not being judged.
        if (phase !== 'opening') mark('judging')
        this.askAgain(this.pendingHead.trim() ? this.pendingHead : CARRY_ON)
    }
    this.passOnWhatWaited()
    this.changed()
    this.deliverTold()
  }

  private passOnWhatWaited(): void {
    if (this.forCardOnResume && CARD_PHASES.includes(this.phase) && this.card?.sendPrompt(this.forCardOnResume)) this.forCardOnResume = ''
  }

  stop(): void {
    if (this.phase !== 'over') this.end('stopped', 'stopped')
  }

  /** Takes it down without a word about how it ended. */
  abandon(): void {
    this.phase = 'over'
    this.forgetCarried()
    this.deferred = false
    this.toldImages.clear()
    clearInterval(this.clock)
    for (const timer of [this.swapClock, this.restClock, this.mailClock]) clearTimeout(timer)
    this.pendingSwap = undefined
    this.restingOnLimit = false
    this.closeCard()
    this.head?.stop()
    this.head = undefined
    this.questions = []
    this.deciding = ''
  }

  private closeCard(): void {
    this.card?.stop()
    this.card = undefined
  }

  // --- A usage limit: waited out, there being no other account to go to -------------------

  private noticeLimit(event: Json, head: boolean): void {
    this.lastStop = limitStop(event) ?? this.lastStop
    if (!isLimitRefusal(event)) return
    const now = Date.now()
    const known = this.lastStop?.resetsAt
    const until = known && known > now ? known : now + UNKNOWN_RESET_MS
    this.refusedUntil = Math.max(this.refusedUntil, until)
    if (head) this.takeBackTheirWords()
    if (this.settling()) return
    const personPaused = this.phase === 'paused'
    if (personPaused) this.windMailClock()
    else {
      this.halt()
      this.restOnLimit(retryAt(this.refusedUntil, now), this.lastStop?.window ?? '')
    }
    this.changed()
  }

  private restOnLimit(at: number, window: string): void {
    this.restingOnLimit = true
    this.edit({ limit: { account: '', window, until: at, reason: 'limit' } })
    const limit = WINDOWS[window] ? `The ${WINDOWS[window]} limit` : 'The usage limit'
    const clock = new Date(at).toTimeString().slice(0, 5)
    const note: RunNote = {
      at: noteStamp(this.run.notes, Date.now()), stepKey: this.boardKey(), who: 'panel', deliveredAt: 0, relayed: '',
      text: `${limit} ran out. The run waits and goes on by itself at ${clock}.`,
      move: { reason: 'limit', from: '', to: '', waits: true, window, until: at },
    }
    this.edit({ notes: [...this.run.notes, note] })
    this.windRestClock(at)
  }

  private windRestClock(at: number): void {
    clearTimeout(this.restClock)
    this.restClock = setTimeout(() => this.wake(), clampDelay(at - Date.now() + RESET_SLACK_MS))
  }

  private wake(): void {
    if (this.phase !== 'paused' || !this.restingOnLimit) return
    const now = Date.now()
    if (this.refusedUntil > now) {
      const at = retryAt(this.refusedUntil, now)
      if (this.run.limit) this.edit({ limit: { ...this.run.limit, until: at } })
      this.windRestClock(at)
      return this.changed()
    }
    this.stopResting()
    this.beginSwap()
    this.changed()
  }

  private stopResting(): void {
    this.restingOnLimit = false
    clearTimeout(this.restClock)
    this.edit({ limit: null })
  }

  /** The person paused the run themselves: their words still go once the limit lets them. */
  private windMailClock(): void {
    const now = Date.now()
    if (this.refusedUntil <= now) return
    clearTimeout(this.mailClock)
    this.mailClock = setTimeout(() => {
      if (this.phase === 'over') return
      if (this.refusedUntil > Date.now()) this.windMailClock()
      else this.deliverTold()
      this.changed()
    }, clampDelay(this.refusedUntil - now + RESET_SLACK_MS))
  }

  private settling(): boolean {
    return this.phase === 'paused' && (this.restingOnLimit || this.pendingSwap !== undefined)
  }

  /** Both conversations raised afresh after hours of waiting, once the turns they stand in are closed. */
  private beginSwap(): void {
    const swap = { thenResume: true }
    this.pendingSwap = swap
    this.swapClock = setTimeout(() => { if (this.pendingSwap === swap) this.swap(swap) }, SWAP_GRACE_MS)
    this.trySwap()
  }

  private trySwap(): void {
    if (!this.pendingSwap || this.phase === 'over') return
    if (this.head?.busy || (this.card?.busy && this.questions.length === 0)) return
    this.swap(this.pendingSwap)
  }

  private swap(swap: { thenResume: boolean }): void {
    this.pendingSwap = undefined
    clearTimeout(this.swapClock)
    this.lastStop = undefined
    if (this.head) this.raiseHead(this.unfenced)
    const { step } = this
    const definition = step && this.cardOf(step)
    if (this.card && step && definition) {
      this.closeCard()
      const resumable = Boolean(step.conversationId && transcriptPath(this.options.cwd, step.conversationId))
      this.card = this.openCard(step, definition, resumable ? step.conversationId : '')
      this.cardStartsOver = !resumable
      // The question went with the process that asked it.
      this.questions = []
      this.deciding = ''
      this.cardTurnEnded = false
      this.edit({ question: null })
      if (this.resumeTo === 'question' || this.resumeTo === 'blocked') {
        this.resumeTo = 'card'
        this.pendingHead = ''
        this.headAskedAt = 0
      }
    }
    this.changed()
    if (swap.thenResume) this.carryOnFromPause()
    else this.deliverTold()
  }

  // --- The clocks ------------------------------------------------------------------------

  private watchTheClock(): void {
    this.clock = setInterval(() => this.tick(), TICK_MS)
  }

  private tick(): void {
    const now = Date.now()
    if (this.answeringPerson && this.personAskedAt > 0 && now - this.personAskedAt >= HEAD_CEILING_MS) return this.endSilent()
    const { step } = this
    if (this.phase === 'card') {
      if (this.cardWaits && !this.helpers.busy()) return this.judgeTheCard(this.helpers.overdue())
      if (!this.pastTheCeiling(now) || !step) return
      if (this.canTakeOver()) return this.takeOver(step, `it ran past its time (${CARD_CEILING_MS / HOUR_MS} hours)`, step.said.trim() ? step.said : step.summary)
      this.editStep(step.key, { failure: 'tooLong' })
      this.end('failed', 'tooLong', `${step.title}: it ran past its time`)
    } else if (this.phase === 'takeover') {
      if (!this.pastTheCeiling(now) || !step) return
      this.editStep(step.key, { failure: 'tooLong' })
      this.end('failed', 'tooLong', `${step.title}: the main thread ran past its time finishing it`)
    } else if (this.headAskedAt > 0 && HEAD_PHASES.includes(this.phase) && now - this.headAskedAt >= HEAD_CEILING_MS) {
      if (step) this.editStep(step.key, { failure: 'headSilent' })
      this.endSilent()
    }
  }

  private pastTheCeiling(now: number): boolean {
    const parked = this.pausedFor + (this.pausedAt > 0 ? now - this.pausedAt : 0)
    return this.cardStartedAt > 0 && now - this.cardStartedAt - parked >= CARD_CEILING_MS
  }

  private startCardClock(): void {
    this.cardStartedAt = Date.now()
    this.pausedFor = 0
    this.pausedAt = 0
  }

  private hold(): void {
    this.pausedAt ||= Date.now()
  }

  private release(): void {
    if (this.pausedAt === 0) return
    this.pausedFor += Date.now() - this.pausedAt
    this.pausedAt = 0
  }

  // --- Ending ------------------------------------------------------------------------------

  private onSessionError(head: boolean, message: string): void {
    if ((!head && this.phase === 'takeover') || this.settling()) return
    this.end('failed', head ? (this.run.headConversationId ? 'refused' : 'noHead') : 'noStart', message)
  }

  private onCrashed(head: boolean): void {
    if ((!head && (this.phase === 'takeover' || this.tookOver)) || this.settling()) return
    const { step } = this
    if (!head && step && CARD_PHASES.includes(this.phase) && this.canTakeOver()) return this.takeOver(step, 'its process went away', step.said.trim() ? step.said : step.summary)
    this.end('failed', 'crashed', head ? "the head's process went away" : "a step's process went away")
  }

  private endSilent(): void {
    this.end('failed', 'headSilent', 'the main thread stopped answering')
  }

  private endMisplaced(): void {
    this.end('failed', 'crashed', 'a step of this run points at a card that is not in it')
  }

  private end(state: Run['state'], failure = '', error = ''): void {
    if (this.phase === 'over') return
    this.run = followClock(this.run, false, this.at, Date.now())
    this.abandon()
    const now = Date.now()
    this.edit({
      state, finishedAt: now, failure: failure || this.run.failure, error: error || this.run.error, question: null, answering: false, limit: null,
      steps: this.run.steps.map((step): Step => {
        if (stepOver(step.state)) return step
        const begun = stepBegun(step.state)
        return {
          ...step, state: begun ? 'failed' : 'skipped', failure: step.failure || (begun ? (state === 'stopped' ? 'stopped' : 'crashed') : ''),
          finishedAt: step.finishedAt || now, said: '',
        }
      }),
    })
    this.changed()
    this.options.finished(this.run)
  }

  get over(): boolean {
    return finished(this.run.state)
  }
}

/** A timer longer than this fires at once. */
const clampDelay = (ms: number): number => Math.min(2 ** 31 - 1, Math.max(0, ms))
