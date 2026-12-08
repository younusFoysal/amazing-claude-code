import { mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ALL, bestStreak, dayNumber, evaluate, fullWeeks, holidayDaysOff, returns } from '../src/stats/achievements'
import { add, dateOf, daysTogether, dayIn, emptyBook, keyOf, markMinute, minutesOf, tokensByDay, tokensByProject, type Book } from '../src/stats/book'
import { Collector, editLines, isTestPath, writtenLines } from '../src/stats/collector'
import { payload } from '../src/stats/index'
import { Ledger } from '../src/stats/ledger'
import { Tokens } from '../src/stats/tokens'

const folder = () => mkdtempSync(join(tmpdir(), 'stats-'))
const ledgerIn = (dir: string) => new Ledger(join(dir, 'statistics.json'), () => {}, () => {}, 100_000)
const read = (dir: string): Book => JSON.parse(readFileSync(join(dir, 'statistics.json'), 'utf8'))

describe('the achievements', () => {
  const root = join(import.meta.dirname, '../..')
  it('are the ids and the thresholds of the plugin', () => {
    const kotlin = readFileSync(join(root, 'src/main/kotlin/io/github/crmapache/amazingclaudecode/stats/Achievements.kt'), 'utf8')
    const theirs = [...kotlin.matchAll(/^ +"([a-z-]+)" to (ladder|milestone)\(([\d_, ]+)\) \{ it\.(\w+) \}/gm)].map((match) => [match[1], match[2], match[3]!.replace(/[_ ]/g, ''), match[4]])
    expect(ALL.map((one) => [one.id, one.ladder ? 'ladder' : 'milestone', String(one.ladder ?? one.milestone), one.metric])).toEqual(theirs)
    expect(ALL).toHaveLength(42)
  })

  it('read a calendar', () => {
    const days = (...dates: string[]) => dates.map(dayNumber)
    expect(bestStreak(days('2026-02-27', '2026-02-28', '2026-03-01', '2026-03-03'))).toBe(3)
    const week = [17, 18, 19, 20, 21, 22, 23].map((one) => dayNumber(`2026-08-${one}`))
    expect(fullWeeks(week)).toBe(1)
    expect(fullWeeks(week.map((day) => day + 1))).toBe(0)
    expect(returns(days('2026-08-01', '2026-08-09', '2026-08-16'))).toBe(1)
    expect(holidayDaysOff(days('2025-12-25'), dayNumber('2025-12-01'), dayNumber('2025-12-28'))).toBe(3)
  })

  it('keep a tier and its moment', () => {
    const book = emptyBook(0)
    book.earned['reader'] = { 1: 5, 2: 7 }
    dayIn(book, 'p', 'P', 1_000)['edits'] = 1
    const states = evaluate(book, 1_000, dateOf)
    expect(states.find((one) => one.id === 'reader')).toEqual({ id: 'reader', tier: 2, steps: 5, value: 0, target: 5000, line: 1000, earned: { 1: 5, 2: 7 } })
    expect(states.find((one) => one.id === 'first-diff')).toEqual({ id: 'first-diff', tier: 5, steps: 1, value: 1, line: 1, earned: { 5: 1_000 } })
  })
})

describe('the book', () => {
  it('joins the minutes of two projects and adds their turns', () => {
    const book = emptyBook(0)
    for (const [key, minutes] of [['a', [1, 2]], ['b', [2, 1439]]] as const) {
      const day = dayIn(book, key, key, 0)
      add(day, 'turns', 2)
      day['biggestEdit'] = key === 'a' ? 5 : 9
      for (const minute of minutes) markMinute(day, minute)
    }
    const [[, day]] = daysTogether(book) as [[string, any]]
    expect([minutesOf(day), day.turns, day.biggestEdit]).toEqual([3, 4, 9])
  })

  it('counts edits the way the feed does', () => {
    expect(editLines('a\nb\nc', 'a\nX\nY\nc')).toEqual({ added: 2, removed: 1 })
    expect(writtenLines('a\nb\n')).toBe(2)
    expect([isTestPath('src/a.test.ts'), isTestPath('tests/a.py'), isTestPath('src/latest.ts')]).toEqual([true, true, false])
  })
})

describe('the ledger', () => {
  it('adds up two windows that count the same day', () => {
    const dir = folder()
    const [one, two] = [ledgerIn(dir), ledgerIn(dir)]
    for (let round = 0; round < 3; round++) {
      one.update((book) => add(dayIn(book, 'p', 'P', 0), 'turns', 10))
      two.update((book) => add(dayIn(book, 'p', 'P', 0), 'turns'))
      one.save()
      two.save()
    }
    expect(read(dir).projects['p']!.days[dateOf(0)]!['turns']).toBe(33)
    expect(one.read().projects['p']!.days[dateOf(0)]!['turns']).toBe(33)
    expect(readdirSync(dir)).toEqual(['statistics.json'])
  })

  it('waits for another window to finish and steps over a dead one', () => {
    const dir = folder()
    const lock = join(dir, 'statistics.json.lock')
    writeFileSync(lock, '')
    const ledger = ledgerIn(dir)
    ledger.update((book) => add(dayIn(book, 'p', 'P', 0), 'turns'))
    ledger.save()
    expect(readdirSync(dir)).toEqual(['statistics.json.lock'])
    utimesSync(lock, 1, 1)
    ledger.close()
    expect(read(dir).projects['p']!.days[dateOf(0)]!['turns']).toBe(1)
  })

  it('puts a file it cannot read aside', () => {
    const dir = folder()
    writeFileSync(join(dir, 'statistics.json'), '{"half')
    const ledger = ledgerIn(dir)
    ledger.update((book) => add(dayIn(book, 'p', 'P', 0), 'turns'))
    ledger.close()
    expect(readdirSync(dir).some((name) => name.includes('.broken-'))).toBe(true)
    expect(read(dir).projects['p']).toBeDefined()
  })
})

describe('the collector', () => {
  const setUp = () => {
    const ledger = ledgerIn(folder())
    let now = new Date(2026, 7, 26, 12, 0).getTime()
    const collector = new Collector('p', 'P', ledger, {
      tab: (id) => (id === 'main' ? { parentGroup: 'main', depth: 0 } : undefined), running: () => [], touched: () => 0,
    }, () => now)
    return { collector, ledger, day: () => ledger.read().projects['p']!.days['2026-08-26'] as any, move: (ms: number) => { now += ms } }
  }
  const edit = (id: string) => ({ type: 'assistant', message: { model: 'claude-opus-5', content: [{ type: 'tool_use', id, name: 'Edit', input: { file_path: '/x/a.test.ts', old_string: 'a', new_string: 'b' } }] } })
  const landed = (id: string, failed = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed }] } })

  it('counts the edit that landed and the turn it was in', () => {
    const { collector, day } = setUp()
    for (const event of [edit('1'), landed('1'), edit('2'), landed('2', true), { type: 'assistant', message: { model: '<synthetic>', content: [] } },
      { type: 'result', duration_ms: 1000, total_cost_usd: 2, usage: { output_tokens: 7 } }, { type: 'result', duration_ms: 600_000, total_cost_usd: 5 }]) collector.line('main', event)
    expect(day()).toMatchObject({ edits: 1, linesAdded: 1, singleLineEdits: 1, tools: { Edit: 2 }, models: { Opus: 2 }, turns: 2, quickTurns: 1, longTurns: 1, cost: 5, tokensOut: 7, testTurns: 1, maxFilesInTurn: 1, sessions: 1, maxTurnsInHour: 2 })
    expect(JSON.stringify(day())).not.toContain('a.test.ts')
  })

  it('counts a message once, however often the journal is sent', () => {
    const { collector, day } = setUp()
    const echo = { type: 'promptEcho', sessionId: 'main', uuid: 'u', tokens: [{ kind: 'text', value: '/compact now' }, { kind: 'chip', chip: { kind: 'img', data: 'x' } }] }
    collector.sent(echo)
    collector.sent({ ...echo, seq: 1 })
    expect(day()).toMatchObject({ prompts: 1, slash: ['compact'], attachments: 1, sessions: 1 })
  })

  it('knows a refused edit, and a question taken back', () => {
    const { collector, day } = setUp()
    collector.sent({ type: 'permission', id: '1', toolName: 'Write' })
    for (const [id, decision] of [['1', 'deny'], ['1', 'deny'], ['2', 'withdrawn'], ['3', 'always']]) collector.sent({ type: 'permissionResolved', sessionId: 'main', id, decision })
    expect(day()).toMatchObject({ permissionsAsked: 2, permissionsDenied: 1, permissionsAllowed: 1, editsRefused: 1 })
  })

  it('starts no conversation by a hand on the keyboard, and counts a fork', () => {
    const { collector, day } = setUp()
    collector.heard({ type: 'stat', kind: 'activity', sessionId: 'empty' })
    expect(day().sessions).toBeUndefined()
    expect(minutesOf(day())).toBe(1)
    collector.heard({ type: 'newSession', sessionId: 'f', kind: 'branch', parentId: 'main' } as any)
    expect(day()).toMatchObject({ forks: 1, maxForksInTree: 1, maxDepth: 1 })
  })

  it('counts a window that ran out once', () => {
    const { collector, day } = setUp()
    const event = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 4_000_000_000 } }
    collector.line('main', event)
    collector.line('main', event)
    collector.line('main', { ...event, rate_limit_info: { ...event.rate_limit_info, isUsingOverage: true, resetsAt: 4_100_000_000 } })
    expect(day().ranOutWindows).toHaveLength(1)
  })
})

describe('the tokens', () => {
  it('are read out of the transcripts once each, whatever the size of a line', async () => {
    const dir = folder()
    const project = join(dir, 'work')
    const transcripts = join(dir, 'projects', 'x', 'subagents')
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, 'webview'))
    mkdirSync(transcripts, { recursive: true })
    const answer = (id: string, output: number, at: string, cwd = join(project, 'webview')) =>
      JSON.stringify({ type: 'assistant', timestamp: at, cwd, requestId: 'r', message: { id, usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: 10, cache_creation_input_tokens: 100 } } })
    const at = '2026-08-26T10:00:00Z'
    const noise = (size: number) => JSON.stringify({ type: 'user', text: `${'é'.repeat(size)} "usage"` })
    writeFileSync(join(dir, 'projects', 'x', 'one.jsonl'), [answer('a', 5, '2026-08-26T10:01:00Z'), answer('a', 50, at), noise(400_000), answer('b', 1, at), noise(10), ...Array.from({ length: 3000 }, (_, i) => answer(`n${i}`, 0, at))].join('\n'))
    writeFileSync(join(transcripts, 'two.jsonl'), `${answer('a', 5, '2026-08-26T10:01:00Z')}\n${answer('c', 1, at, dir)}\nnot json "usage"\n`)

    const ledger = ledgerIn(dir)
    const tokens = new Tokens(join(dir, 'projects'), ledger, () => {})
    const first = tokens.refresh()
    expect(tokens.reading).toBe(true)
    await first
    expect(tokens.reading).toBe(false)
    const total = 161 + 112 + 3000 * 111 + 112
    const book = ledger.read()
    expect(Object.values(tokensByDay(book)).flat().reduce((a, b) => a + b, 0)).toBe(total)
    expect(tokensByProject(book).get(keyOf(project))).toEqual({ name: 'work', tokens: { [dateOf(Date.parse(at))]: total - 112 } })

    await tokens.refresh()
    const again = payload(ledger.read(), keyOf(project), 'VS Code', false)
    expect(Object.values(again.tokens!).flat().reduce((a, b) => a + b, 0)).toBe(total)
    expect(again.achievements).toHaveLength(42)
    expect(JSON.stringify(ledger.read())).not.toContain(dir)
  })
})
