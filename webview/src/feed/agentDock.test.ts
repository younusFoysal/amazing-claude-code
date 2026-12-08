import { describe, expect, it } from 'vitest'
import { agentPieces, agentsAtWork, doingNow, errandOf } from './agentDock'
import type { FeedItem, TaskItem } from './types'

const task = (over: Partial<TaskItem> = {}): TaskItem => ({
  id: 't', kind: 'task', target: 'Explore', meta: 'Find callers', errand: 'Find callers', duration: '', percent: 0, log: [], pending: true, ...over,
})
const user = { id: 'u', kind: 'user' } as FeedItem

describe('the agents over the field', () => {
  it('stand while any of them works, the finished ones of the request beside them', () => {
    const items = [task({ id: 'old', pending: false }), user, task({ id: 'done', pending: false }), task({ id: 'on' })]
    expect(agentsAtWork(items).map((one) => one.id)).toEqual(['done', 'on'])
  })

  it('outlive the message said over them', () => {
    expect(agentsAtWork([task(), user]).map((one) => one.id)).toEqual(['t'])
  })

  it('go once all are done', () => {
    expect(agentsAtWork([user, task({ pending: false })])).toEqual([])
  })

  it('keep their errand while saying what they do now', () => {
    const busy = task({ meta: 'Reading a.txt' })
    expect([errandOf(busy), doingNow(busy)]).toEqual(['Find callers', 'Reading a.txt'])
    expect(doingNow(task())).toBe('')
  })
})

describe('an agent screen', () => {
  it('tells steps from words, and reads the words whole', () => {
    expect(agentPieces([
      { text: 'Read: a.txt', tone: 'dim' }, { text: 'Skill…', tone: 'dim' }, { text: '→ Bash' },
      { text: 'Found:', said: 'Found:\n- one' }, { text: 'Found:', tone: 'dim' }, { text: '' }, { text: 'tail' },
      { text: '', tone: 'bad', note: { kind: 'taskEnded', outcome: 'failed' } },
    ])).toEqual([
      { kind: 'step', tool: 'Read', target: 'a.txt' }, { kind: 'step', tool: 'Skill', target: '' }, { kind: 'step', tool: 'Bash', target: '' },
      { kind: 'words', text: 'Found:\n- one\ntail' },
      { kind: 'note', note: { kind: 'taskEnded', outcome: 'failed' }, bad: true },
    ])
  })

  it('reads a report once, though it comes twice', () => {
    const report = 'Done:\n\n```\na\n```'
    const pieces = agentPieces([{ text: 'Done:', said: report }, ...report.split('\n').map((text) => ({ text }))])
    expect(pieces).toEqual([{ kind: 'words', text: report }])
  })

  it('keeps the fences of a report that was never said', () => {
    const report = 'Done:\n```\na\n```\n\n```\nb\n```'
    expect(agentPieces(report.split('\n').map((text) => ({ text })))).toEqual([{ kind: 'words', text: report }])
  })
})
