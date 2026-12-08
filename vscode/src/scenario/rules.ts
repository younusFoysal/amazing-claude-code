import type { ScenarioRoadmapStop } from '../../../webview/src/protocol'
import {
  clamp, finished, MAX_STAGE_ITEMS, MAX_STAGE_REPEAT, newId, newStep, repeatOf, same, shortHash, stepBegun, stepOver,
  type Card, type CardSlot, type Json, type Queue, type Queued, type Run, type RunItem, type RunNote, type RunSummary, type Scenario, type Schedule, type Stage, type Step,
} from './model'
import { said } from './talk'

/* The arithmetic of scenarios, with no process and no file in it. Ports of the plugin's objects of the same names. */

// --- ScenarioRules -------------------------------------------------------------

const INPUT_RE = /\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g
const SLOT_RE = /\[\[\s*([a-zA-Z0-9_-]+)\s*\]\]/g
export const NAME_RE = /^[a-zA-Z0-9_-]+$/

const names = (text: string, re: RegExp): string[] => [...new Set([...text.matchAll(re)].map((match) => match[1]!))]
const fill = (text: string, re: RegExp, values: Record<string, string>): string =>
  text.replace(re, (whole, name: string) => (Object.hasOwn(values, name) ? values[name]! : whole))

export const mentionedInputs = (text: string): string[] => names(text, INPUT_RE)
export const mentionedSlots = (text: string): string[] => names(text, SLOT_RE)
export const fillInputs = (text: string, values: Record<string, string>): string => fill(text, INPUT_RE, values)
export const fillSlots = (text: string, values: Record<string, string>): string => fill(text, SLOT_RE, values)

/** What the head is asked for: the declared slots, any the prompt mentions undeclared, never the item of a list. */
export const slotsToFill = (stage: Stage, card: Card): CardSlot[] => {
  const declared = card.slots.filter((slot) => slot.name.trim())
  const known = new Set(declared.map((slot) => slot.name))
  const stray = mentionedSlots(card.prompt).filter((name) => !known.has(name)).map((name) => ({ id: name, name, description: '' }))
  return [...declared, ...stray].filter((slot) => slot.name !== stage.each?.name)
}

export const passesOf = (stage: Stage): number => clamp(stage.repeat, 1, MAX_STAGE_REPEAT)
export const loopsUntilDone = (stage: Stage): boolean => stage.untilDone && !stage.each
const plannedPasses = (stage: Stage): number => (stage.each ? 1 : passesOf(stage))
export const cardRuns = (scenario: Scenario): number => scenario.stages.reduce((sum, stage) => sum + stage.cards.length * plannedPasses(stage), 0)
export const listKey = (stageId: string): string => `${stageId}:list`
const keyOf = (stageId: string, cardId: string, pass: number): string => `${stageId}:${cardId}:${pass}`

/** Every card of every pass, in order - written out before anything runs. */
export const plan = (scenario: Scenario): Step[] =>
  scenario.stages.flatMap((stage) =>
    Array.from({ length: plannedPasses(stage) }, (_, at) => at + 1).flatMap((pass) =>
      stage.cards.map((card) => newStep({ key: keyOf(stage.id, card.id, pass), stageId: stage.id, cardId: card.id, pass, title: card.title.trim() || 'Untitled' }))))

/** Whether it may be run at all; the editor's own copy of these (webview/src/scenarios/rules.ts) says which and where. */
export const problemsOf = (scenario: Scenario): string[] => {
  const problems: string[] = []
  const inputs = new Set<string>()
  for (const { name } of scenario.inputs) {
    if (!NAME_RE.test(name)) problems.push('badInputName')
    else if (inputs.has(name)) problems.push('duplicateInput')
    inputs.add(name)
  }
  if (scenario.stages.length === 0) problems.push('noStages')
  for (const stage of scenario.stages) {
    if (stage.cards.length === 0) problems.push('emptyStage')
    const item = stage.each && NAME_RE.test(stage.each.name) ? stage.each.name : undefined
    if (stage.each) {
      if (!item) problems.push('badItemName')
      if (!stage.each.description.trim()) problems.push('noItemList')
    }
    for (const card of stage.cards) {
      if (!card.prompt.trim()) problems.push('noPrompt')
      const slots = new Set<string>()
      for (const { name } of card.slots) {
        if (!NAME_RE.test(name)) problems.push('badSlotName')
        else if (slots.has(name)) problems.push('duplicateSlot')
        else if (name === item) problems.push('itemSlotClash')
        if (NAME_RE.test(name)) slots.add(name)
      }
      if (mentionedInputs(card.prompt).some((name) => !inputs.has(name))) problems.push('unknownInput')
      if (mentionedSlots(card.prompt).some((name) => !slots.has(name) && name !== item)) problems.push('undeclaredSlot')
    }
  }
  return problems
}

export const runnable = (scenario: Scenario): boolean => problemsOf(scenario).length === 0

export const missingInputs = (scenario: Scenario, values: Record<string, string>): string[] =>
  scenario.inputs.filter((input) => input.required && input.name.trim() && !values[input.name]?.trim()).map((input) => input.name)

/** A question left unanswered is an empty answer, not a `{{name}}` standing in a prompt. */
export const answersFor = (scenario: Scenario, values: Record<string, string>): Record<string, string> => {
  const declared = scenario.inputs.map((input) => input.name).filter((name) => name.trim())
  return { ...Object.fromEntries(declared.map((name) => [name, values[name] ?? ''])), ...values }
}

// --- StageList: a stage that runs once per item --------------------------------

export interface Listed { label: string; value: string }
export type ListReading = { kind: 'missing' } | { kind: 'unusable'; places: number[] } | { kind: 'tooLong'; count: number } | { kind: 'items'; items: Listed[] }

const labelOf = (text: string): string => {
  const line = text.trim().split(/\s+/).join(' ')
  return line.length <= 120 ? line : `${line.slice(0, 120)}...`
}

const itemOf = (element: unknown): Listed | undefined => {
  if (element && typeof element === 'object' && !Array.isArray(element)) {
    const value = said(element as Json, 'value').trim()
    return value ? { label: labelOf(said(element as Json, 'label').trim() || value), value } : undefined
  }
  const value = ['string', 'number', 'boolean'].includes(typeof element) ? String(element).trim() : ''
  return value ? { label: labelOf(value), value } : undefined
}

/** One unreadable item spoils the answer: dropped, it would never get its pass and never be mentioned again. */
export const readList = (body: Json): ListReading => {
  const array = body['items']
  if (!Array.isArray(array)) return { kind: 'missing' }
  const listed = array.map(itemOf)
  const places = listed.flatMap((one, at) => (one ? [] : [at + 1]))
  if (places.length) return { kind: 'unusable', places }
  if (listed.length > MAX_STAGE_ITEMS) return { kind: 'tooLong', count: listed.length }
  return { kind: 'items', items: listed as Listed[] }
}

const passStep = (stageId: string, cardId: string, pass: number, title: string, item: RunItem): Step =>
  newStep({ key: keyOf(stageId, cardId, pass), cardId, stageId, pass, title, item })

/** The pass that stood in for the list replaced by one per item; an empty list leaves it there, skipped. */
export const expandList = (steps: Step[], stage: Stage, items: Listed[], now: number): Step[] => {
  const first = steps.findIndex((step) => step.stageId === stage.id)
  if (first < 0) return steps
  let end = first
  while (steps[end]?.stageId === stage.id) end++
  const written = items.length === 0
    ? steps.slice(first, end).map((step): Step => ({ ...step, state: 'skipped', startedAt: 0, finishedAt: now, item: { label: '', value: '', index: 0, count: 0, again: '' } }))
    : items.flatMap((listed, at) => stage.cards.map((card) =>
        passStep(stage.id, card.id, at + 1, card.title.trim() || 'Untitled', { ...listed, index: at + 1, count: items.length, again: '' })))
  return [...steps.slice(0, first), ...written, ...steps.slice(end)]
}

/** An item may be put off once; a second go is done or not. */
export const canPutOff = (step: Step): boolean => Boolean(step.item && step.item.count > 0 && !step.item.again)

/** The rest of the item's pass skipped, and a second go at it written at the end of the stage, from the card put off. */
export const putOff = (steps: Step[], at: number, reason: string, now: number): Step[] => {
  const step = steps[at]
  const item = step?.item
  if (!step || !item) return steps
  const samePass = (one: Step): boolean => one.stageId === step.stageId && one.pass === step.pass
  const marked = steps.map((one, index): Step => (index > at && samePass(one) && !stepOver(one.state) ? { ...one, state: 'skipped', finishedAt: now } : one))
  const pass = Math.max(...marked.filter((one) => one.stageId === step.stageId).map((one) => one.pass)) + 1
  const its = marked.filter(samePass)
  const again = its.slice(its.findIndex((one) => one.key === step.key)).map((one) => passStep(one.stageId, one.cardId, pass, one.title, { ...item, again: reason }))
  const end = marked.findLastIndex((one) => one.stageId === step.stageId) + 1
  return [...marked.slice(0, end), ...again, ...marked.slice(end)]
}

/** The first step of another pass after the one at [at]. */
export const afterPass = (steps: Step[], at: number): number => {
  const step = steps[at]
  if (!step) return steps.length
  const next = steps.findIndex((one, index) => index > at && (one.stageId !== step.stageId || one.pass !== step.pass))
  return next < 0 ? steps.length : next
}

// --- A run's own arithmetic ----------------------------------------------------

/**
 * Where an ended run is picked up: at the card cut short after the last finished one, or right after that one.
 * Not "the first that is not done": the passes a loop never needed are skipped rows before cards that did run.
 */
export const carryOnPoint = (run: Run): { at: number; begun: boolean } | undefined => {
  if (!finished(run.state) || run.state === 'done' || !run.headConversationId) return undefined
  const lastDone = run.steps.findLastIndex((step) => step.state === 'done')
  const cut = run.steps.findIndex((step, index) => index > lastDone && stepBegun(step.state))
  if (cut >= 0) return { at: cut, begun: true }
  return lastDone + 1 < run.steps.length ? { at: lastDone + 1, begun: false } : undefined
}

/** The clock of a run: what it stands still for, paused or waiting for a person, is not work. */
export const followClock = (run: Run, resting: boolean, board: number, now: number): Run => {
  if (resting) return run.restingSince === 0 ? { ...run, restingSince: now } : run
  if (run.restingSince === 0) return run
  const length = Math.max(0, now - run.restingSince)
  return {
    ...run,
    rested: run.rested + length,
    restingSince: 0,
    steps: run.steps.map((step, at) => (at === board && stepBegun(step.state) && !stepOver(step.state) ? { ...step, rested: (step.rested ?? 0) + length } : step)),
  }
}

/** A run whose editor went away, closed when it was last known to be alive rather than when it was found. */
export const abandoned = (run: Run, now: number): Run => {
  const end = run.writtenAt > 0 ? Math.min(now, Math.max(run.startedAt, run.writtenAt)) : now
  const rest = run.restingSince > 0 ? Math.max(0, end - run.restingSince) : 0
  return {
    ...run,
    state: 'failed', answering: false, failure: run.failure || 'crashed', finishedAt: run.finishedAt || end,
    rested: run.rested + rest, restingSince: 0, question: null, limit: null,
    steps: run.steps.map((step): Step => {
      if (stepOver(step.state)) return step
      const begun = stepBegun(step.state)
      return {
        ...step, state: begun ? 'failed' : 'skipped', failure: step.failure || (begun ? 'crashed' : ''),
        finishedAt: step.finishedAt || end, rested: (step.rested ?? 0) + (begun ? rest : 0),
      }
    }),
  }
}

export const summarise = (run: Run): RunSummary => {
  const here = run.steps.find((step) => !stepOver(step.state) && stepBegun(step.state)) ?? run.steps.findLast((step) => stepBegun(step.state))
  const stageOf = (id: string): number => run.snapshot.stages.findIndex((stage) => stage.id === id) + 1
  // Before its plan is written down the road is the plan itself, so a card does not grow under the eye.
  const steps = run.steps.length ? run.steps : plan(run.snapshot)
  const road = steps.map((step): ScenarioRoadmapStop => ({
    state: step.state, stage: stageOf(step.stageId), pass: step.pass, title: (step.item?.label.trim() ? step.item.label : step.title).slice(0, 80),
  }))
  const standing = road.find((stop) => !stepOver(stop.state)) ?? road.at(-1)
  return {
    id: run.id, scenarioId: run.scenarioId, scenarioName: run.scenarioName, scope: run.scope, startedAt: run.startedAt, finishedAt: run.finishedAt,
    state: run.state, total: run.total, done: run.steps.filter((step) => step.state === 'done').length, failure: run.failure, cost: run.cost,
    inputs: run.inputs, tokens: run.tokens, idle: run.idle, rested: run.rested, restingSince: run.restingSince,
    stageTitle: run.snapshot.stages[(standing?.stage ?? 1) - 1]?.title ?? '', at: here?.title ?? '',
    asking: run.question ? run.question.title.trim() || run.question.tool : '',
    roadmap: finished(run.state) ? [] : road, starred: run.starred, ...(run.limit ? { limit: run.limit } : {}),
  }
}

/** What a run's first answer is called: a link by its tail, which is the part that tells two of them apart. */
export const answerLabel = (inputs: Record<string, string>, chars: number): string => {
  const line = (Object.values(inputs).find((value) => value.trim()) ?? '').trimStart().split('\n')[0]!.trim()
  return linkName(line).slice(0, chars)
}

const linkName = (line: string): string => {
  if (!/^https?:\/\/\S+$/i.test(line)) return line
  try {
    const url = new URL(line)
    const parts = decodeURIComponent(url.pathname).split('/').filter(Boolean)
    const last = parts.at(-1)
    if (!last) return url.hostname.replace(/^www\./, '') || line
    return /^\d+$/.test(last) && parts.length > 1 ? `${parts.at(-2)}/${last}` : last
  } catch {
    return line
  }
}

// --- HeadMail: what the person writes to the main thread while the run goes ----

/** Now, into the card's work the head is doing itself, or not yet: a turn owing an object is not talked into. */
export const mailWay = (at: { turnOpen: boolean; answeringPerson: boolean; doingCardWork: boolean; waitingOnOthers: boolean }): 'now' | 'intoWork' | 'later' => {
  if (at.answeringPerson) return 'later'
  if (at.doingCardWork && at.turnOpen) return 'intoWork'
  return !at.turnOpen && at.waitingOnOthers ? 'now' : 'later'
}

export const mailWaiting = (notes: RunNote[]): RunNote[] => notes.filter((note) => note.who === 'person' && !note.deliveredAt).sort((a, b) => a.at - b.at)

/** The person's notes of these moments marked as read at [now], or as waiting again with 0. */
export const mailMarked = (notes: RunNote[], stamps: number[], now: number): RunNote[] =>
  notes.map((note) => (note.who === 'person' && stamps.includes(note.at) ? { ...note, deliveredAt: now } : note))

/** Notes are told apart by their moment, so no two may share one. */
export const noteStamp = (notes: RunNote[], now: number): number => Math.max(now, ...notes.map((note) => note.at + 1))

/** The field's tokens for the timeline, without the bytes of pictures: the record goes out on every change. */
export const shownTokens = (tokens: unknown): unknown =>
  Array.isArray(tokens)
    ? tokens.filter((one) => one && typeof one === 'object' && !Array.isArray(one)).map((one: Json) => {
        if (!one['chip'] || typeof one['chip'] !== 'object') return one
        const { data: _, ...chip } = one['chip']
        return { ...one, chip }
      })
    : undefined

// --- Limits --------------------------------------------------------------------

export const UNKNOWN_RESET_MS = 15 * 60_000
/** The reset is the server's clock: asked a few seconds early, it refuses again. */
export const RESET_SLACK_MS = 30_000
export const retryAt = (until: number | undefined, now: number): number => Math.max(until ?? now + UNKNOWN_RESET_MS, now + 60_000)

// --- Schedules -----------------------------------------------------------------

export const GRACE_MS = 5 * 60_000

export const nextHour = (schedule: Pick<Schedule, 'at' | 'repeat' | 'weekday'>, from: number): number => {
  const minutes = clamp(schedule.at, 0, 24 * 60 - 1)
  const start = new Date(from)
  const day = (ahead: number): Date => new Date(start.getFullYear(), start.getMonth(), start.getDate() + ahead, 0, minutes)
  const first = day(0).getTime() > from ? 0 : 1
  const weekday = (date: Date): number => date.getDay() || 7
  const suits = (date: Date): boolean => {
    switch (repeatOf(schedule.repeat)) {
      case 'weekdays': return weekday(date) <= 5
      case 'weekly': return weekday(date) === clamp(schedule.weekday, 1, 7)
      default: return true
    }
  }
  let ahead = first
  while (!suits(day(ahead))) ahead++
  return day(ahead).getTime()
}

export const isDue = (schedule: Schedule, now: number): boolean => schedule.nextAt >= now - GRACE_MS && schedule.nextAt <= now
export const isMissed = (schedule: Schedule, now: number): boolean => schedule.nextAt >= 1 && schedule.nextAt < now - GRACE_MS
/** The hour after the one that has come: zero for one that comes once. */
export const armedHour = (schedule: Schedule, firedAt: number): number =>
  repeatOf(schedule.repeat) === 'once' ? 0 : nextHour(schedule, Math.max(firedAt, schedule.nextAt))

/** A fixed name for records without one: two windows reading one file must arrive at the same. */
export const identify = (list: Schedule[]): Schedule[] => {
  const taken = new Set(list.map((one) => one.id).filter(Boolean))
  return list.map((one) => {
    if (one.id) return one
    const seed = [one.scenarioId, one.scope, one.at, one.repeat, one.weekday].join(' ')
    let id = shortHash(seed, 16)
    for (let attempt = 1; taken.has(id); attempt++) id = shortHash(`${seed} ${attempt}`, 16)
    taken.add(id)
    return { ...one, id }
  })
}

export const putSchedule = (list: Schedule[], schedule: Schedule): Schedule[] =>
  schedule.id && list.some((one) => one.id === schedule.id)
    ? list.map((one) => (one.id === schedule.id ? schedule : one))
    : [...list, { ...schedule, id: newId() }]

/** Compare and set: whoever still finds the hour as it read it takes it. */
export const claimHour = (list: Schedule[], id: string, expected: number, next: number): Schedule[] | undefined => {
  const found = list.find((one) => one.id && one.id === id)
  return found && found.nextAt === expected ? list.map((one) => (one === found ? { ...one, nextAt: next } : one)) : undefined
}

/** How the hour came out, laid over the record as it stands now: somebody may have edited it meanwhile. */
export const settleHour = (list: Schedule[], id: string, due: number, firedAt: number, ran: boolean): Schedule[] =>
  list.flatMap((one) => {
    if (!id || one.id !== id) return [one]
    if (ran && one.repeat === 'once') return []
    return [{ ...one, lastAt: ran ? firedAt : one.lastAt, missedAt: ran ? 0 : due }]
  })

/** Records follow their scenario from shelf to shelf, and go with it - but not over a shelf that could not be read. */
export const keepOnly = <T extends { scenarioId: string; scope: Scenario['scope'] }>(list: T[], project: Scenario[] | undefined, user: Scenario[] | undefined): T[] => {
  const all = [...(project ?? []), ...(user ?? [])]
  return list.flatMap((one) => {
    const found = all.filter((scenario) => scenario.id === one.scenarioId)
    if (found.length === 1) return [{ ...one, scope: found[0]!.scope }]
    return found.length > 1 || !project || !user ? [one] : []
  })
}

// --- The queue -----------------------------------------------------------------

/** A run raised by the queue has a minute to reach the disk before its absence counts as an ending. */
export const SETTLING_MS = 60_000

export interface Going { id: string; name: string; startedAt: number }
export interface Ahead { outcome: string; going: Going[] }
export type QueueMove = { kind: 'wait' } | { kind: 'hold' | 'follow'; queue: Queue } | { kind: 'start'; queue: Queue; entry: Queued }

const behind = (queue: Queue, outcome: string, now: number): boolean =>
  outcome !== 'going' && !(outcome === 'unknown' && now - queue.raisedAt < SETTLING_MS)

/** "Go on" forgets the run it stopped on too: its ending is what the next step would read and stop on again. */
export const letGo = (queue: Queue): Queue => ({
  ...queue, held: false, heldWhy: '', heldName: '', runId: '', runName: '', raisedAt: 0,
  waiting: queue.waiting.map((entry, at) => (at === 0 ? { ...entry, failure: '' } : entry)),
})

/** Onto an empty queue whose run is behind it the turn starts afresh: nobody was standing on that ending. */
export const putQueued = (queue: Queue, entry: Queued, outcome: string, now: number): Queue => {
  const base = queue.waiting.length === 0 && behind(queue, outcome, now) ? letGo(queue) : queue
  return { ...base, waiting: [...base.waiting, entry] }
}

export const clearQueue = (queue: Queue): Queue => ({ ...queue, waiting: [], held: false, heldWhy: '', heldName: '' })

export const removeQueued = (queue: Queue, id: string): Queue => {
  const waiting = queue.waiting.filter((entry) => !id || entry.id !== id)
  if (waiting.length === queue.waiting.length) return queue
  return waiting.length === 0 ? clearQueue(queue) : { ...queue, waiting }
}

export const moveQueued = (queue: Queue, id: string, by: number): Queue => {
  const at = queue.waiting.findIndex((entry) => entry.id === id)
  const to = at + by
  if (at < 0 || !by || to < 0 || to >= queue.waiting.length) return queue
  const waiting = [...queue.waiting]
  waiting.splice(to, 0, ...waiting.splice(at, 1))
  return { ...queue, waiting }
}

export const queuedMode = (queue: Queue, id: string, afterSuccess: boolean): Queue =>
  ({ ...queue, waiting: queue.waiting.map((entry) => (entry.id === id ? { ...entry, afterSuccess } : entry)) })

export const stepQueue = (queue: Queue, ahead: Ahead, runId: string, now: number): QueueMove => {
  // The run it stopped on is going again: there is nothing to stop on any more.
  if (queue.held) return ahead.outcome === 'going' ? { kind: 'follow', queue: { ...queue, held: false, heldWhy: '', heldName: '' } } : { kind: 'wait' }
  const entry = queue.waiting[0]
  if (!entry || !behind(queue, ahead.outcome, now)) return { kind: 'wait' }
  const clean = ahead.outcome === 'done' || ahead.outcome === 'none'
  if (!clean && entry.afterSuccess) return { kind: 'hold', queue: { ...queue, held: true, heldWhy: ahead.outcome, heldName: queue.runName } }
  // Behind any run of the project, whoever raised it: the working copy is one.
  const beside = ahead.going.filter((run) => run.id !== queue.runId).sort((a, b) => b.startedAt - a.startedAt)[0]
  if (beside) return { kind: 'follow', queue: { ...queue, runId: beside.id, runName: beside.name, raisedAt: now } }
  return { kind: 'start', entry, queue: { ...queue, waiting: queue.waiting.slice(1), runId, runName: entry.scenarioName, raisedAt: now } }
}

export const refuseQueued = (queue: Queue, entry: Queued, why: string): Queue => ({
  ...queue, waiting: [{ ...entry, failure: why }, ...queue.waiting.filter((one) => one.id !== entry.id)],
  runId: '', runName: '', raisedAt: 0, held: true, heldWhy: why, heldName: entry.scenarioName,
})

export const keepQueue = (queue: Queue, project: Scenario[] | undefined, user: Scenario[] | undefined): Queue => {
  const waiting = keepOnly(queue.waiting, project, user)
  return same(waiting, queue.waiting) ? queue : { ...queue, waiting }
}
