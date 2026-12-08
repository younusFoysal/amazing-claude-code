import { createHash, randomUUID } from 'node:crypto'
import type {
  Scenario, ScenarioCard, ScenarioCardSlot, ScenarioQueued, ScenarioQueueState, ScenarioRepeat, ScenarioRun, ScenarioRunItem,
  ScenarioRunLimit, ScenarioRunNote, ScenarioRunState, ScenarioRunStep, ScenarioRunSummary, ScenarioSchedule, ScenarioScope,
  ScenarioStage, ScenarioStageEach, ScenarioStepState,
} from '../../../webview/src/protocol'
import type { Json } from '../platform'

/*
 * The shapes of scenarios and runs as the disk holds them. The plugin (scenario/Scenario.kt, ScenarioRun.kt)
 * reads and writes the very same files, so a field renamed or retyped here is a scenario it can no longer open.
 */

export type { Json, Scenario, ScenarioScope as Scope }
export type Card = ScenarioCard
export type CardSlot = ScenarioCardSlot
export type Stage = ScenarioStage
export type StageEach = ScenarioStageEach
export type RunItem = ScenarioRunItem
export type Step = ScenarioRunStep
export type RunNote = ScenarioRunNote
export type RunState = ScenarioRunState
export type StepState = ScenarioStepState
export type RunSummary = ScenarioRunSummary
export type Schedule = ScenarioSchedule
export type Queued = ScenarioQueued
export type Queue = ScenarioQueueState

export type Run = Omit<ScenarioRun, 'limit'> & {
  limit: ScenarioRunLimit | null
  idle: number
  rested: number
  restingSince: number
  answering: boolean
  /** When the record was last written by whoever walks the run: where a run left by a dead editor is closed. */
  writtenAt: number
  starred: boolean
}

export const SCENARIO_VERSION = 1
export const MAX_STAGE_REPEAT = 10
export const MAX_STAGE_ITEMS = 50
export const MAX_CARD_RETRIES = 5

export const finished = (state: string): boolean => state === 'done' || state === 'failed' || state === 'stopped'
export const stepOver = (state: string): boolean => state === 'done' || state === 'failed' || state === 'skipped'
export const stepBegun = (state: string): boolean => state !== 'waiting' && state !== 'skipped'

export const newId = (): string => randomUUID().replaceAll('-', '').slice(0, 16)

/** An id comes back from a page and goes into a path. */
export const usableId = (id: unknown): id is string => typeof id === 'string' && /^[\p{L}\p{Nd}_-]{1,64}$/u.test(id)

export const shortHash = (text: string, length: number): string => createHash('sha256').update(text, 'utf8').digest('base64url').slice(0, length)

/** The plugin's name for a project's folder under ~/.amazing-claude-code: a hash of its path as IntelliJ spells it. */
export const projectKey = (cwd: string): string => {
  const path = process.platform === 'win32' ? cwd.replaceAll('\\', '/').replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : cwd
  return path ? shortHash(path, 16) : 'unknown'
}

export const same = (one: unknown, other: unknown): boolean => one === other || JSON.stringify(one) === JSON.stringify(other)
export const shorten = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit)}...`)
export const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

const str = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
const num = (value: unknown, fallback = 0): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const bool = (value: unknown, fallback = false): boolean => (typeof value === 'boolean' ? value : fallback)
const objects = (value: unknown): Json[] => (Array.isArray(value) ? value.filter((one) => one && typeof one === 'object' && !Array.isArray(one)) : [])
const object = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {})
export const strings = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(object(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
export const scopeOf = (raw: unknown): ScenarioScope => (raw === 'user' ? 'user' : 'project')

/** A scenario read off the disk or out of a message: every field there, nothing else, in the plugin's order. */
export const scenarioOf = (raw: unknown, scope: ScenarioScope): Scenario => {
  const of = object(raw)
  const head = object(of['head'])
  return {
    version: num(of['version'], SCENARIO_VERSION),
    id: str(of['id']),
    name: str(of['name']),
    createdAt: Math.trunc(num(of['createdAt'])),
    updatedAt: Math.trunc(num(of['updatedAt'])),
    inputs: objects(of['inputs']).map((one) => ({
      id: str(one['id']), name: str(one['name']), label: str(one['label']), placeholder: str(one['placeholder']), required: bool(one['required']),
    })),
    head: {
      briefing: str(head['briefing']), model: str(head['model']), effort: str(head['effort']), permissionMode: str(head['permissionMode'], 'default'),
      onQuestion: str(head['onQuestion'], 'head') as 'head', retries: clamp(Math.trunc(num(head['retries'], 2)), 0, MAX_CARD_RETRIES),
      onGiveUp: str(head['onGiveUp'], 'stop') as 'stop',
    },
    stages: objects(of['stages']).map((stage) => ({
      id: str(stage['id']),
      title: str(stage['title']),
      repeat: clamp(Math.trunc(num(stage['repeat'], 1)), 1, MAX_STAGE_REPEAT),
      untilDone: bool(stage['untilDone']),
      each: stage['each'] ? { name: str(object(stage['each'])['name']), description: str(object(stage['each'])['description']) } : null,
      cards: objects(stage['cards']).map((card) => ({
        id: str(card['id']),
        title: str(card['title']),
        prompt: str(card['prompt']),
        slots: objects(card['slots']).map((slot) => ({ id: str(slot['id']), name: str(slot['name']), description: str(slot['description']) })),
        dod: str(card['dod']),
        after: str(card['after']),
        model: str(card['model']),
        effort: str(card['effort']),
        permissionMode: str(card['permissionMode']),
      })),
    })),
    scope,
  }
}

/** The shelf is where the file lies, not what it says, so it is never written into one. */
export const withoutShelf = ({ scope: _, ...rest }: Scenario): Omit<Scenario, 'scope'> => rest

/** Four spaces, as the plugin writes it: a project's scenario lives in git, and two editors must not fight over it. */
export const scenarioText = (scenario: Scenario): string => JSON.stringify(withoutShelf(scenario), null, 4)

export const newStep = (over: Partial<Step>): Step => ({
  key: '', cardId: '', stageId: '', pass: 1, title: '', state: 'waiting', conversationId: '', startedAt: 0, finishedAt: 0, slots: {}, prompt: '',
  said: '', summary: '', nudges: [], verdict: '', verdictReason: '', handoff: '', failure: '', error: '', cost: 0, tokens: 0, takeOver: '', rested: 0,
  item: null, ...over,
})

export const newRun = (over: Partial<Run> & Pick<Run, 'snapshot'>): Run => ({
  id: '', scenarioId: '', scenarioName: '', scope: 'project', startedAt: 0, finishedAt: 0, state: 'starting', runFrom: '', inputs: {}, total: 0,
  headConversationId: '', steps: [], notes: [], question: null, failure: '', error: '', cost: 0, tokens: 0, idle: 0, rested: 0, restingSince: 0,
  writtenAt: 0, starred: false, answering: false, limit: null, ...over,
})

/** A record of a run, whoever wrote it; nothing for one that is not a record at all. */
export const runOf = (raw: unknown): Run | undefined => {
  const of = object(raw)
  if (!str(of['id']) || !str(of['state'])) return undefined
  return newRun({
    ...(of as Run),
    scope: scopeOf(of['scope']),
    snapshot: withoutShelf(scenarioOf(of['snapshot'], scopeOf(of['scope']))) as Scenario,
    inputs: strings(of['inputs']),
    steps: objects(of['steps']).map((one) => newStep(one as Step)),
    notes: objects(of['notes']) as RunNote[],
    question: of['question'] ?? null,
    limit: of['limit'] ?? null,
  })
}

const REPEATS: ScenarioRepeat[] = ['once', 'daily', 'weekdays', 'weekly']
export const repeatOf = (raw: unknown): ScenarioRepeat => REPEATS.find((one) => one === raw) ?? 'once'

export const scheduleOf = (one: Json): Schedule => ({
  id: str(one['id']), scenarioId: str(one['scenarioId']), scope: scopeOf(one['scope']), at: Math.trunc(num(one['at'])), repeat: repeatOf(one['repeat']),
  weekday: Math.trunc(num(one['weekday'], 1)), inputs: strings(one['inputs']), nextAt: num(one['nextAt']), lastAt: num(one['lastAt']), missedAt: num(one['missedAt']),
})

export const emptyQueue = (): Queue => ({ waiting: [], runId: '', runName: '', raisedAt: 0, held: false, heldWhy: '', heldName: '' })

export const queueOf = (one: Json): Queue => ({
  waiting: objects(one['waiting']).map((entry) => ({
    id: str(entry['id']), scenarioId: str(entry['scenarioId']), scope: scopeOf(entry['scope']), scenarioName: str(entry['scenarioName']),
    inputs: strings(entry['inputs']), afterSuccess: bool(entry['afterSuccess'], true), addedAt: num(entry['addedAt']), failure: str(entry['failure']),
  })),
  runId: str(one['runId']), runName: str(one['runName']), raisedAt: num(one['raisedAt']), held: bool(one['held']), heldWhy: str(one['heldWhy']), heldName: str(one['heldName']),
})
