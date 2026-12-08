import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { draftOf, readDraft, withInputBrackets } from '../src/scenario/author'
import { questionAnswers, questionOptions, questionTitle } from '../src/scenario/engine'
import { judge, judgeCommand } from '../src/scenario/fence'
import { ScenarioFile } from '../src/scenario/file'
import { emptyQueue, newRun, newStep, scenarioOf, scenarioText, scheduleOf, type Queued, type Run, type Scenario, type Step } from '../src/scenario/model'
import * as rules from '../src/scenario/rules'
import { QueueStore, RunStore, ScenarioConversations, ScenarioStore, ScheduleStore } from '../src/scenario/store'
import { addWords, BackgroundWork, HELPERS_COMMAND_MS, isLimitRefusal, limitStop, livePiece, newest, TurnEndings } from '../src/scenario/stream'
import * as talk from '../src/scenario/talk'

let home = ''
const was = { ...process.env }
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'scenario-'))
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude') })
})
afterAll(() => {
  process.env = was
  rmSync(home, { recursive: true, force: true })
})

const scenario = (over: object = {}): Scenario => scenarioOf({
  id: 's1', name: 'Round', createdAt: 1, updatedAt: 1,
  stages: [{ id: 'a', title: 'A', cards: [{ id: 'c', title: 'C', prompt: 'do it' }] }], ...over,
}, 'project')

describe('the fence of the main thread', () => {
  // The plugin's own table: the two fences are one boundary, and this is what keeps them one.
  const kotlin = readFileSync(join(__dirname, '../../src/test/kotlin/io/github/crmapache/amazingclaudecode/scenario/HeadFenceTest.kt'), 'utf8')
  const table = [...kotlin.matchAll(/assert(True|False)\(allowed\("((?:[^"\\]|\\.)*)"\)\)/g)].map((one) => ({ ok: one[1] === 'True', command: one[2]!.replace(/\\(.)/g, '$1') }))

  it('has the table', () => expect(table.length).toBeGreaterThan(70))
  it.each(table)('$command is $ok', ({ ok, command }) => expect(judgeCommand(command).ok).toBe(ok))
  it('lets no writing tool through', () => {
    for (const tool of ['Write', 'Edit', 'NotebookEdit', 'AskUserQuestion', 'Task', 'SomethingNew']) expect(judge(tool, { file_path: 'x' }).ok).toBe(false)
    expect(judge('Bash', { command: 'rm x' }).ok).toBe(false)
  })
})

describe('the rules', () => {
  it('asks for declared and stray slots, and never for the item', () => {
    const { stages: [stage] } = scenario({ stages: [{ id: 'a', each: { name: 'item', description: 'd' }, cards: [{ id: 'c', prompt: '[[item]] [[x]] [[y]]', slots: [{ id: '1', name: 'x', description: 'X' }] }] }] })
    expect(rules.slotsToFill(stage!, stage!.cards[0]!).map((slot) => slot.name)).toEqual(['x', 'y'])
  })
  it('fills what it knows and leaves the rest standing', () => {
    expect(rules.fillInputs('{{ a }} {{b}}', { a: '$&' })).toBe('$& {{b}}')
    expect(rules.fillSlots('[[constructor]]', {})).toBe('[[constructor]]')
  })
  it('knows what cannot be run', () => {
    expect(rules.problemsOf(scenario())).toEqual([])
    expect(rules.runnable(scenario({ stages: [] }))).toBe(false)
    expect(rules.problemsOf(scenario({ stages: [{ id: 'a', cards: [{ id: 'c', prompt: '{{no}} [[no]]' }] }] }))).toEqual(['unknownInput', 'undeclaredSlot'])
  })
  it('plans a pass per repeat', () => {
    expect(rules.plan(scenario({ stages: [{ id: 'a', repeat: 3, cards: [{ id: 'c', prompt: 'p' }] }] })).map((step) => step.key)).toEqual(['a:c:1', 'a:c:2', 'a:c:3'])
  })
  it('picks an ended run up at the card cut short', () => {
    const run = (state: Run['state'], ...states: Step['state'][]): Run =>
      newRun({ snapshot: scenario(), state, headConversationId: 'h', steps: states.map((one, at) => newStep({ key: String(at), state: one })) })
    expect(rules.carryOnPoint(run('stopped', 'done', 'failed', 'skipped'))).toEqual({ at: 1, begun: true })
    expect(rules.carryOnPoint(run('stopped', 'done', 'done', 'skipped'))).toEqual({ at: 2, begun: false })
    expect(rules.carryOnPoint(run('failed', 'done', 'skipped', 'skipped', 'done', 'failed'))).toEqual({ at: 4, begun: true })
    expect(rules.carryOnPoint(run('stopped', 'skipped'))).toEqual({ at: 0, begun: false })
    expect(rules.carryOnPoint(run('done', 'done'))).toBeUndefined()
    expect(rules.carryOnPoint(run('running', 'running'))).toBeUndefined()
    expect(rules.carryOnPoint({ ...run('failed', 'skipped'), headConversationId: '' })).toBeUndefined()
  })
  it('does not count standing still as work', () => {
    const run = newRun({ snapshot: scenario(), steps: [newStep({ key: 'b', state: 'running', startedAt: 2 })] })
    const paused = rules.followClock(rules.followClock(run, true, 0, 100), true, 0, 130)
    const back = rules.followClock(paused, false, 0, 170)
    expect([back.rested, back.restingSince, back.steps[0]!.rested]).toEqual([70, 0, 70])
    expect(rules.followClock(run, false, 0, 1)).toBe(run)
  })
  it('closes an abandoned run when it was last alive', () => {
    const closed = rules.abandoned(newRun({ snapshot: scenario(), state: 'running', startedAt: 10, writtenAt: 50, steps: [newStep({ state: 'running' }), newStep({ state: 'waiting' })] }), 900)
    expect([closed.state, closed.failure, closed.finishedAt]).toEqual(['failed', 'crashed', 50])
    expect(closed.steps.map((step) => [step.state, step.failure])).toEqual([['failed', 'crashed'], ['skipped', '']])
  })
  it('names a run by its first answer', () => {
    expect(rules.answerLabel({ a: ' ', t: 'ACC-12\nmore' }, 40)).toBe('ACC-12')
    expect(rules.answerLabel({ t: 'https://github.com/a/b/pull/45' }, 40)).toBe('pull/45')
    expect(rules.answerLabel({ t: 'https://www.example.com/' }, 40)).toBe('example.com')
  })
  it('delivers the words of a person when the head is free', () => {
    const at = { turnOpen: false, answeringPerson: false, doingCardWork: false, waitingOnOthers: true }
    expect(rules.mailWay(at)).toBe('now')
    expect(rules.mailWay({ ...at, turnOpen: true })).toBe('later')
    expect(rules.mailWay({ ...at, answeringPerson: true })).toBe('later')
    expect(rules.mailWay({ ...at, turnOpen: true, doingCardWork: true })).toBe('intoWork')
    expect(rules.shownTokens([{ kind: 'chip', chip: { value: 'i', data: 'x' } }])).toEqual([{ kind: 'chip', chip: { value: 'i' } }])
  })
})

describe('a stage over a list', () => {
  const list = scenario({ stages: [
    { id: 'plans', each: { name: 'card', description: 'the cards' }, cards: [{ id: 'plan', title: 'Plan', prompt: 'p [[card]]' }, { id: 'check', title: 'Check', prompt: 'c' }] },
    { id: 'end', cards: [{ id: 'sum', title: 'Sum', prompt: 's' }] },
  ] })
  const planned = rules.plan(list)
  const stage = list.stages[0]!
  const items = (...labels: string[]) => labels.map((label) => ({ label, value: `v-${label}` }))

  it('is read whole or not at all', () => {
    expect(rules.readList({ items: [{ label: 'T', value: 'a' }, 'b'] })).toEqual({ kind: 'items', items: [{ label: 'T', value: 'a' }, { label: 'b', value: 'b' }] })
    expect(rules.readList({ items: [{ value: 'a' }, { label: 'none' }, null, 7] })).toEqual({ kind: 'unusable', places: [2, 3] })
    expect(rules.readList({ ready: true })).toEqual({ kind: 'missing' })
    expect(rules.readList({ items: Array(51).fill('x') })).toEqual({ kind: 'tooLong', count: 51 })
  })
  it('becomes a pass per item', () => {
    const steps = rules.expandList(planned, stage, items('one', 'two'), 5)
    expect(steps.map((step) => step.key)).toEqual(['plans:plan:1', 'plans:check:1', 'plans:plan:2', 'plans:check:2', 'end:sum:1'])
    const empty = rules.expandList(planned, stage, [], 5)
    expect(empty.map((step) => step.state)).toEqual(['skipped', 'skipped', 'waiting'])
    expect(rules.afterPass(empty, 0)).toBe(2)
  })
  it('puts an item off once, to the end of the stage', () => {
    const steps = rules.expandList(planned, stage, items('one', 'two'), 0)
    expect([rules.canPutOff(steps[0]!), rules.canPutOff(planned[0]!)]).toEqual([true, false])
    const after = rules.putOff(steps, 0, 'it was down', 7)
    expect(after.map((step) => step.key)).toEqual(['plans:plan:1', 'plans:check:1', 'plans:plan:2', 'plans:check:2', 'plans:plan:3', 'plans:check:3', 'end:sum:1'])
    expect(after[1]!.state).toBe('skipped')
    expect(after[4]!.item).toMatchObject({ label: 'one', again: 'it was down' })
    expect(rules.canPutOff(after[4]!)).toBe(false)
  })
})

describe('the queue', () => {
  const entry = (id = 'q1', over: Partial<Queued> = {}): Queued => ({ id, scenarioId: 's1', scope: 'project', scenarioName: 'Round', inputs: {}, afterSuccess: true, addedAt: 1, failure: '', ...over })
  const queue = (over = {}, ...waiting: Queued[]) => ({ ...emptyQueue(), waiting, ...over })
  const step = (one: ReturnType<typeof queue>, outcome: string, going: rules.Going[] = [], now = 2000) => rules.stepQueue(one, { outcome, going }, 'r2', now)

  it('goes one at a time', () => {
    expect(step(queue({}, entry()), 'none')).toMatchObject({ kind: 'start', entry: { id: 'q1' }, queue: { runId: 'r2', waiting: [] } })
    expect(step(queue({ runId: 'r1' }, entry()), 'going').kind).toBe('wait')
    expect(step(queue({ runId: 'r1' }, entry()), 'done').kind).toBe('start')
  })
  it('stops on a failure unless told otherwise', () => {
    expect(step(queue({ runId: 'r1', runName: 'B' }, entry()), 'failed')).toMatchObject({ kind: 'hold', queue: { held: true, heldWhy: 'failed', heldName: 'B' } })
    expect(step(queue({ runId: 'r1' }, entry('q', { afterSuccess: false })), 'failed').kind).toBe('start')
    expect(step(queue({ held: true, runId: 'r1' }, entry()), 'failed').kind).toBe('wait')
    expect(step(queue({ held: true, runId: 'r1' }, entry()), 'going')).toMatchObject({ kind: 'follow', queue: { held: false } })
    expect(step(rules.letGo(queue({ held: true, runId: 'r1' }, entry())), 'none').kind).toBe('start')
  })
  it('stands behind a run somebody else began, the newest first', () => {
    expect(step(queue({}, entry()), 'none', [{ id: 'a', name: 'A', startedAt: 1 }, { id: 'b', name: 'B', startedAt: 2 }])).toMatchObject({ kind: 'follow', queue: { runId: 'b', runName: 'B' } })
  })
  it('gives a run it raised time to reach the disk', () => {
    expect(step(queue({ runId: 'r1', raisedAt: 1500 }, entry()), 'unknown').kind).toBe('wait')
    expect(step(queue({ runId: 'r1', raisedAt: 1500 }, entry()), 'unknown', [], 1500 + rules.SETTLING_MS).kind).toBe('hold')
  })
  it('lets only one of two windows take a turn, and keeps a file it cannot read', () => {
    const file = join(home, 'queue.json')
    const one = new QueueStore('', new ScenarioFile(file)), two = new QueueStore('', new ScenarioFile(file))
    expect(one.edit((all) => rules.putQueued(all, entry(), 'none', 1))).toBe(true)
    const ahead = () => ({ outcome: 'none', going: [] })
    expect([one.claimNext(ahead, 'r1', 5).kind, two.claimNext(ahead, 'r2', 5).kind]).toEqual(['start', 'wait'])
    writeFileSync(file, '{broken')
    expect(one.stored()).toBeUndefined()
    expect(one.edit(() => emptyQueue())).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe('{broken')
  })
})

describe('the hours', () => {
  const monday = (hour: number, minute = 0, day = 6): number => new Date(2025, 0, day, hour, minute).getTime()
  const hour = (at: number, repeat: 'once' | 'daily' | 'weekdays' | 'weekly' = 'once', weekday = 1) => ({ at: at * 60, repeat, weekday })

  it('come when they should', () => {
    expect(rules.nextHour({ at: 570, repeat: 'once', weekday: 1 }, monday(8))).toBe(monday(9, 30))
    expect(rules.nextHour(hour(7), monday(8))).toBe(monday(7, 0, 7))
    expect(rules.nextHour(hour(8, 'weekdays'), monday(9, 0, 10))).toBe(monday(8, 0, 13))
    expect(rules.nextHour(hour(10, 'weekly', 4), monday(8))).toBe(monday(10, 0, 9))
    expect(rules.nextHour(hour(18, 'weekly', 1), monday(8))).toBe(monday(18))
  })
  it('are due for five minutes and missed after', () => {
    const at = (nextAt: number) => scheduleOf({ nextAt })
    expect([rules.isDue(at(940_000), 1e6), rules.isMissed(at(940_000), 1e6)]).toEqual([true, false])
    expect([rules.isDue(at(1), 1e6), rules.isMissed(at(1), 1e6)]).toEqual([false, true])
    expect([rules.isDue(at(0), 1e6), rules.isMissed(at(0), 1e6)]).toEqual([false, false])
  })
  it('are taken by one window alone, and an edit meanwhile survives', () => {
    const file = join(home, 'schedules.json')
    const one = new ScheduleStore('', new ScenarioFile(file)), two = new ScheduleStore('', new ScenarioFile(file))
    one.put(scheduleOf({ scenarioId: 's1', at: 540, repeat: 'daily', nextAt: monday(9) }))
    const [found] = one.stored()!
    expect([one.claim(found!, monday(9)), two.claim(found!, monday(9))]).toEqual([true, false])
    two.put({ ...one.stored()![0]!, at: 600 })
    one.settle(found!.id, found!.nextAt, monday(9), true)
    expect(one.stored()).toMatchObject([{ at: 600, lastAt: monday(9), nextAt: monday(9, 0, 7) }])
  })
  it('that come once go when they ran and stay when they did not', () => {
    const list = [scheduleOf({ id: 'x', repeat: 'once', nextAt: 0 })]
    expect(rules.settleHour(list, 'x', 5, 6, true)).toEqual([])
    expect(rules.settleHour(list, 'x', 5, 6, false)).toMatchObject([{ missedAt: 5 }])
  })
  it('follow their scenario, and survive a shelf that cannot be read', () => {
    const list = [scheduleOf({ id: 'x', scenarioId: 's1', scope: 'project' })]
    expect(rules.keepOnly(list, [], [{ ...scenario(), scope: 'user' }])[0]!.scope).toBe('user')
    expect(rules.keepOnly(list, [], [])).toEqual([])
    expect(rules.keepOnly(list, [], undefined)).toHaveLength(1)
  })
  it('without a name get the same one every time', () => {
    const list = [scheduleOf({ scenarioId: 's1' }), scheduleOf({ scenarioId: 's1' })]
    expect(rules.identify(list)).toEqual(rules.identify(list))
    expect(new Set(rules.identify(list).map((one) => one.id)).size).toBe(2)
  })
})

describe('the shelves', () => {
  it('write what the plugin writes, letter for letter', () => {
    const kotlin = `{
    "version": 1,
    "id": "smoke",
    "name": "Two notes",
    "createdAt": 1757000000000,
    "updatedAt": 1757000000000,
    "inputs": [
        {
            "id": "i1",
            "name": "topic",
            "label": "About",
            "placeholder": "",
            "required": true
        }
    ],
    "head": {
        "briefing": "Tiny — \\"quoted\\".",
        "model": "",
        "effort": "low",
        "permissionMode": "acceptEdits",
        "onQuestion": "head",
        "retries": 1,
        "onGiveUp": "stop"
    },
    "stages": [
        {
            "id": "s1",
            "title": "Write",
            "repeat": 1,
            "untilDone": false,
            "each": null,
            "cards": [
                {
                    "id": "c1",
                    "title": "Note",
                    "prompt": "Write about {{topic}}.",
                    "slots": [],
                    "dod": "",
                    "after": "",
                    "model": "",
                    "effort": "",
                    "permissionMode": ""
                }
            ]
        }
    ]
}`
    expect(scenarioText(scenarioOf(JSON.parse(kotlin), 'user'))).toBe(kotlin)
  })
  it('keep, order, move and copy', () => {
    const cwd = join(home, 'proj')
    mkdirSync(cwd, { recursive: true })
    const store = new ScenarioStore(cwd, join(home, '.claude'))
    const made = ['One', 'Two', 'Three'].map((name, at) => store.save(scenario({ id: '', name, createdAt: at + 1 }), 'project')!)
    const names = () => store.all().map((one) => `${one.name}@${one.scope}`)
    expect(names()).toEqual(['One@project', 'Two@project', 'Three@project'])
    expect(store.place(made[2]!.id, 'project', 'project', made[0]!.id)).toBeUndefined()
    expect(store.place(made[1]!.id, 'project', 'user', '')).toBeUndefined()
    expect(names()).toEqual(['Three@project', 'One@project', 'Two@user'])
    expect(store.place('gone', 'project', 'user', '')).toBe('scenarioGone')
    expect(store.duplicate(made[0]!.id, 'project')!.name).toBe('One copy')
    store.save(store.find(made[0]!.id, 'project')!, 'user')
    expect(store.find(made[0]!.id, 'project')).toBeUndefined()
    expect([store.delete('../x', 'user'), store.delete(made[0]!.id, 'user'), store.delete(made[0]!.id, 'user')]).toEqual([false, true, false])
    writeFileSync(join(store.directory('project'), 'bad.json'), '{')
    expect(names()).toEqual(['Three@project', 'One copy@project', 'Two@user'])
    expect(new ScenarioStore(join(home, 'nowhere')).shelf('project')).toBeUndefined()
  })
})

describe('the runs', () => {
  it('are kept, starred, and closed only when nobody walks them', () => {
    const runs = new RunStore('/p')
    const run = newRun({ id: 'r1', snapshot: scenario(), state: 'running', startedAt: 1, steps: [newStep({ key: 'k', state: 'running', conversationId: 'c1' })], headConversationId: 'h1' })
    runs.keep(run, 1000)
    runs.star('r1', true)
    expect([runs.read('r1')!.starred, runs.read('r1')!.writtenAt]).toEqual([true, 1000])
    expect(runs.repairAbandoned(new Set(), 50_000)).toBe(false)
    expect([runs.repairAbandoned(new Set(), 500_000), runs.repairAbandoned(new Set(), 530_000)]).toEqual([false, true])
    expect(runs.read('r1')).toMatchObject({ state: 'failed', failure: 'crashed', finishedAt: 1000 })
    expect(runs.reopen('r1')).toMatchObject({ id: 'r1', state: 'failed' })
    expect(runs.reopen('r1')).toBe('runBusy')
    expect(new ScenarioConversations('/p').all()).toEqual(new Set(['h1', 'c1']))
    new ScenarioConversations('/p').release('h1')
    expect(new ScenarioConversations('/p').all()).toEqual(new Set(['c1']))
    runs.delete('r1')
    expect(runs.summaries()).toEqual([])
  })
  it('a dead holder does not keep a file locked', () => {
    const file = new ScenarioFile(join(home, 'x.json'))
    writeFileSync(`${file.path}.hold`, '999999 x')
    expect(file.underLock(() => 1)).toBe(1)
    writeFileSync(`${file.path}.hold`, `${process.pid} x`)
    expect(file.underLock(() => 1)).toBeUndefined()
  })
})

describe('the stream', () => {
  const text = (id: string, words: string, parent?: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text: words }] }, parent_tool_use_id: parent })
  const stop = (reason: string, parent?: string) => ({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: reason } }, parent_tool_use_id: parent })
  const result = (words: string) => ({ type: 'result', result: words })
  const read = (...events: object[]) => {
    const turn = new TurnEndings()
    events.forEach((event) => turn.read(event))
    return turn.last
  }
  it('keeps the report a hook talked over', () => {
    expect(read(text('1', 'Report.'), stop('end_turn'), text('2', 'Style.'), stop('end_turn'), result('Style.'))).toEqual(['Report.', 'Style.'])
    expect(read(text('1', 'Now tests.'), stop('tool_use'), text('2', 'Green.'), stop('end_turn'), result('Green.'))).toEqual(['Green.'])
    expect(read(text('s', 'Found.', 'x'), stop('end_turn', 'x'), text('1', 'Ok.'), stop('end_turn'), result('Ok.'))).toEqual(['Ok.'])
    expect(read(text('1', 'A'), text('1', 'B'), stop('end_turn'), result('B'))).toEqual(['A\n\nB'])
    expect(read(text('1', 'Done.'), result('Done.'))).toEqual(['Done.'])
    expect(read(text('1', 'Report.'), stop('end_turn'), result('API Error'))).toEqual(['Report.', 'API Error'])
  })
  it('shows the newest words', () => {
    const delta = (words: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: words } } })
    const start = { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } }
    expect([start, delta('A.'), start, delta('B.')].reduce((said, event) => { const piece = livePiece(event); return piece === undefined ? said : addWords(said, piece, 99) }, '')).toBe('A.\n\nB.')
    expect(newest('First paragraph that will go.\n\nSecond one, kept whole.\n\nThird.', 40)).toBe('Second one, kept whole.\n\nThird.')
    expect(newest('one long line without any breaks in it at all, going on and on', 25)).toBe('...at all, going on and on')
    expect(newest('Here is the change:\n\n```kotlin\nval a = 1\nval b = 2\nval c = 3\n```\n\nDone.', 34)).toBe('```kotlin\nval b = 2\nval c = 3\n```\n\nDone.')
    expect(newest('````md\n```ts\nconst a = 1\n```\nline one\nline two\n````\n\nDone.', 30)).toBe('````md\nline one\nline two\n````\n\nDone.')
  })
  it('waits for helpers, for a helper’s command a while, and not for a server', () => {
    const level = (...tasks: [string, string][]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: tasks.map(([task_id, task_type]) => ({ task_id, task_type })) })
    const work = new BackgroundWork()
    work.read(level(['a', 'local_agent']), 0)
    expect(work.busy(0)).toBe(true)
    work.read({ type: 'system', subtype: 'task_started', task_id: 'b', task_type: 'local_bash', owned_by_subagent: true }, 0)
    work.read(level(['b', 'local_bash']), 0)
    expect([work.busy(HELPERS_COMMAND_MS - 1), work.busy(HELPERS_COMMAND_MS), work.overdue(HELPERS_COMMAND_MS)]).toEqual([true, false, true])
    work.read({ type: 'system', subtype: 'task_notification', task_id: 'b' }, 1)
    work.read(level(['b', 'local_bash']), 1)
    expect(work.busy(1)).toBe(false)
  })
  it('tells a limit that stops work from one that does not', () => {
    const event = (over = {}) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 100, ...over } })
    expect(limitStop(event(), 1)).toEqual({ window: 'five_hour', resetsAt: 100_000 })
    expect([limitStop(event(), 200_000), limitStop(event({ isUsingOverage: true }), 1), limitStop(event({ status: 'allowed' }), 1)]).toEqual([undefined, undefined, undefined])
    expect([isLimitRefusal({ type: 'assistant', error: 'rate_limit' }), isLimitRefusal({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: 'x' })]).toEqual([true, false])
  })
})

describe('the talk', () => {
  it('finds the object under the words', () => {
    expect(talk.readReply(['Fine.\n\n```json\n{"done": true}\n```'])).toMatchObject({ words: 'Fine.', body: { done: true } })
    expect(talk.readReply(['No object here.']).body).toBeUndefined()
  })
  it('briefs on one line without quotes', () => {
    for (const briefing of [talk.HEAD_BRIEFING, talk.TAKE_OVER_BRIEFING, talk.cardBriefing('it said "no"\nand left')]) expect(briefing).not.toMatch(/["\n\r]/)
  })
  it('answers a question by its option', () => {
    const ask = { requestId: 'r', toolName: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'alpha' }, { label: 'beta' }] }] } }
    expect([questionTitle(ask), questionOptions(ask)]).toEqual(['Which?', ['alpha', 'beta']])
    expect(questionAnswers(ask, "let's take Beta")).toEqual({ answers: { 'Which?': 'beta' } })
    expect(questionAnswers(ask, 'gamma')).toEqual({ answers: { 'Which?': 'gamma' } })
    expect(questionAnswers({ requestId: 'r', toolName: 'Bash', input: { command: 'ls' } }, 'yes')).toBeUndefined()
  })
})

describe('the author', () => {
  it('reads a scenario out of an answer, and an error out of an error', () => {
    const answer = { name: 'N', inputs: [{ name: 'topic' }, { name: 'bad name' }], stages: [{ title: 'S', repeat: 99, cards: [{ prompt: 'about [[topic]] [[x]]', slots: [{ name: 'x' }], permissionMode: 'root' }, { prompt: '' }] }, { cards: [] }] }
    const { scenario: read } = readDraft(JSON.stringify({ type: 'result', result: `Here:\n${JSON.stringify(answer)}` }))
    expect(read).toMatchObject({ name: 'N', id: '', inputs: [{ name: 'topic' }], stages: [{ repeat: 10, cards: [{ prompt: 'about {{topic}} [[x]]', permissionMode: '' }] }] })
    expect(read!.stages).toHaveLength(1)
    expect(readDraft(JSON.stringify({ type: 'result', is_error: true, result: 'no credit' }))).toEqual({ error: 'no credit' })
    expect(readDraft('sorry').error).toBeTruthy()
    expect(draftOf({ stages: [] })).toBeUndefined()
    expect(withInputBrackets('[[a]] [[b]]', ['a', 'b'], ['b'])).toBe('{{a}} [[b]]')
  })
})
