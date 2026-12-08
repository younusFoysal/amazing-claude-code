import { describe, expect, it } from 'vitest'
import { splitCommand } from '../src/hub'
import { BRIEFING, launchArgs } from '../src/launch'
import { bringBack, revert } from '../src/revert'
import { anchorBefore, cutLines } from '../src/rewinds'
import { matcher } from '../src/search'
import { Tab } from '../src/tab'
import { page, personSaid, projectSlug, replayable } from '../src/transcripts'

const line = (parent: string | null, uuid: string, type = 'user', extra = {}) =>
  JSON.stringify({ parentUuid: parent, type, uuid, message: { content: `text of ${uuid}` }, ...extra })

describe('launch', () => {
  const base = { model: '', effort: '', mode: 'manual', settingSources: '', bypassAllowed: false }
  it('survives a shell it did not ask for', () => {
    for (const arg of launchArgs({ ...base, resume: 'x' })) expect(arg).not.toMatch(/["\r\n]/)
    expect(BRIEFING.length).toBeGreaterThan(100)
  })
  it('resumes, or forks at the pinned message', () => {
    expect(launchArgs({ ...base, resume: 'c1' }).slice(-2)).toEqual(['--resume', 'c1'])
    expect(launchArgs({ ...base, fork: { parent: 'c1', at: 'm9' } }).slice(-5)).toEqual(['--resume', 'c1', '--fork-session', '--resume-session-at', 'm9'])
  })
  it('never offers to skip the checks unless that is allowed', () => {
    expect(launchArgs(base)).not.toContain('--allow-dangerously-skip-permissions')
  })
})

describe('taking an edit back', () => {
  const patch = { kind: 'patch' as const, hunks: [{ oldStart: 1, newStart: 1, lines: [' a', '-b', '+B', ' c'] }] }
  it('undoes and redoes a patch', () => {
    expect(revert('a\nB\nc\n', [patch])).toEqual({ kind: 'text', text: 'a\nb\nc\n' })
    expect(bringBack('a\nb\nc\n', [patch])).toEqual({ kind: 'text', text: 'a\nB\nc\n' })
  })
  it('leaves alone a file somebody has changed since', () => {
    expect(revert('a\nmine\nc\n', [patch]).kind).toBe('changed')
  })
  it('deletes a created file only while it holds what was created', () => {
    const create = { kind: 'create' as const, content: 'x\n' }
    expect(revert('x\n', [create]).kind).toBe('delete')
    expect(revert('x and mine\n', [create]).kind).toBe('changed')
    expect(bringBack(null, [create])).toEqual({ kind: 'text', text: 'x\n' })
  })
})

describe('transcripts', () => {
  it('drops what a rewind has cut off and keeps what came after', () => {
    const lines = [
      line(null, 'u1'), line('u1', 'a1', 'assistant'), line('a1', 'u2'), line('u2', 'a2', 'assistant'),
      JSON.stringify({ type: 'last-prompt', rewound: true, leafUuid: 'a1' }), line('a1', 'u3'),
    ]
    expect([...cutLines(lines)]).toEqual([2, 3])
  })
  it('finds the message before another', () => {
    const lines = [line(null, 'u1'), line('u1', 'a1', 'assistant'), line('a1', 'u2')]
    expect(anchorBefore(lines, 'u2')).toBe('a1')
    expect(anchorBefore(lines, 'u1')).toBeNull()
    expect(anchorBefore(lines, 'nope')).toBeUndefined()
  })
  it('names the folder the way the CLI does', () => {
    expect(projectSlug('/Users/me/My App')).toBe('-Users-me-My-App')
    expect(projectSlug('/' + 'a'.repeat(300)).length).toBeGreaterThan(200)
  })
  it('pages from the end and says where the next page begins', () => {
    const lines = Array.from({ length: 100 }, (_, i) => line(i ? `m${i - 1}` : null, `m${i}`))
    const last = page(lines)
    expect(last.entries).toHaveLength(60)
    expect(last.cursor).toBe('m40')
    const above = page(lines, last.cursor)
    expect(above.entries).toHaveLength(40)
    expect(above.cursor).toBeUndefined()
  })
  it('shortens what a tool printed and never what a person wrote', () => {
    const long = 'x'.repeat(20_000)
    const tool = replayable(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: long }] } }))
    expect(tool?.['message'].content[0].content.length).toBeLessThan(9000)
    expect(replayable(JSON.stringify({ type: 'user', message: { content: long } }))?.['message'].content[0].text).toHaveLength(20_000)
  })
  it('does not take the CLI talking to itself for a person', () => {
    expect(personSaid({ type: 'user', message: { content: '<local-command-stdout>x</local-command-stdout>' } })).toBeUndefined()
    expect(personSaid({ type: 'user', message: { content: 'hello' } })).toBe('hello')
  })
})

describe('search', () => {
  it('wants every word, and treats signs as signs', () => {
    expect(matcher({ query: 'foo bar' }).spans('a foo')).toBeUndefined()
    expect(matcher({ query: 'a.b' }).spans('axb')).toBeUndefined()
    expect(matcher({ query: 'FOO' }).spans('a foo')).toEqual([[2, 5]])
    expect(matcher({ query: 'foo', wholeWords: true }).spans('foobar')).toBeUndefined()
  })
})

describe('a tab', () => {
  const tab = () => new Tab({ id: 't', title: 'new session', titleSource: 'default', groupId: 't', depth: 0, conversationId: '', model: '', effort: '', mode: 'manual' })
  it('keeps a name the person gave', () => {
    const one = tab()
    expect(one.rename('mine', 'user')).toBe(true)
    expect(one.rename('guess', 'llm')).toBe(false)
  })
  it('never hands out a number twice, even after a wipe', () => {
    const one = tab()
    one.record({ type: 'x' })
    one.wipe()
    expect(one.record({ type: 'y' })['seq']).toBe(2)
  })
})

it('takes a command apart the way a shell would', () => {
  expect(splitCommand('npx -y "some pkg" --flag')).toEqual(['npx', '-y', 'some pkg', '--flag'])
})
