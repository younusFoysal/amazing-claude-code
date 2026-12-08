import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Its own temporary folder is the one place the list leaves out.
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()), tmpdir: () => '/nowhere' }))
const { eachLine, elsewhere, findAnywhere, projectSlug, readLines } = await import('../src/transcripts')

let base: string
let before: string | undefined
const none = () => new Set<string>()
const said = (cwd: string, text: string) => JSON.stringify({ parentUuid: null, type: 'user', uuid: 'u', cwd, message: { content: text } })
const put = (folder: string, id: string, ...lines: string[]) => {
  const dir = join(base, 'projects', projectSlug(folder))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${id}.jsonl`), lines.join('\n') + '\n')
  return join(dir, `${id}.jsonl`)
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(process.cwd(), '.transcripts-')))
  before = process.env['CLAUDE_CONFIG_DIR']
  process.env['CLAUDE_CONFIG_DIR'] = base
})
afterEach(() => {
  rmSync(base, { recursive: true, force: true })
  if (before === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = before
})

it('lists the conversations of the other folders, with the folder each is held in', async () => {
  const there = join(base, 'My Project')
  mkdirSync(there)
  put('/here', 'mine', said('/here', 'of this one'))
  // The agent had stepped into another folder by then: the one that counts is the one it was started in.
  put(there, 'other', said(`${there}/src`, 'of the other'), said(there, 'more'))
  put('/long/gone', 'lost', said('/long/gone', 'nowhere to go on'))
  put(there, 'run', said(there, 'of a scenario'))
  put('/private/tmp/x', 'passing', said('/private/tmp/x', 'a test'))
  const list = await elsewhere('/here', (folder) => (folder === there ? new Set(['run']) : none()))
  expect(list.map(({ id, folder, gone, messages }) => [id, folder, gone ?? false, messages]).sort()).toEqual([['lost', '/long/gone', true, 1], ['other', there, false, 2]])
})

it('finds one by its name', () => {
  const path = put('/some/where', 'abc', said('/some/where', 'hello'))
  expect(findAnywhere('abc')).toEqual({ path, folder: '/some/where' })
  expect(findAnywhere('nope')).toBeUndefined()
  expect(findAnywhere('../abc')).toBeUndefined()
})

it('reads lines whole across the pieces a file is read in', () => {
  const lines = ['é'.repeat(3_000_000), '', 'short', 'x'.repeat(9_000_000), 'last']
  const path = join(base, 'file')
  writeFileSync(path, lines.join('\n'))
  const found: string[] = []
  eachLine(path, (line) => found.push(line))
  expect(found.map((line) => line.length)).toEqual([3_000_000, 5, 9_000_000, 4])
  expect(found[0]).toBe(lines[0])
  expect(readLines(path)).toHaveLength(4)
  expect(readLines(join(base, 'none'))).toEqual([])
  expect(tmpdir()).toBe('/nowhere')
})
