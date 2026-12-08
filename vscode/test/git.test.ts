import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compare, linesOf } from '../src/git/compare'
import { blockedByChanges, branchesOf, carryTo, commit, describe as describeChanges, findRepos, look, looksSecret, namesOf, onStash, pull, push, pushTarget, repoOf, rollBack, stash, stashesOf, switchTo, type Change } from '../src/git/git'

let base: string
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const make = (name: string): string => {
  const root = join(base, name)
  mkdirSync(root, { recursive: true })
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.email', 'a@b.c')
  sh(root, 'config', 'user.name', 'A')
  sh(root, 'config', 'commit.gpgsign', 'false')
  for (const file of ['a.txt', 'b.txt', 'c.txt']) put(join(root, file), `${file}\nline\nline\nline\n`)
  sh(root, 'add', '-A')
  sh(root, 'commit', '-qm', 'first')
  return root
}
const pick = async (root: string, ...paths: string[]): Promise<Change[]> => (await look(root)).changes.filter(({ path }) => paths.includes(path))
const inCommit = (root: string) => sh(root, 'show', '--name-status', '--format=', 'HEAD').split('\n').filter(Boolean).sort()

beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'git-'))) })
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('finding repositories', () => {
  it('reaches those inside folders and inside one another, and not inside packages', async () => {
    const outer = make('top')
    const inner = make('top/Others/App')
    make('top/node_modules/pkg')
    expect(await findRepos([outer])).toEqual([inner, outer])
    expect(repoOf([inner, outer], join(inner, 'a.txt'))).toBe(inner)
    expect(repoOf([inner, outer], join(outer, 'Others/Apple'))).toBe(outer)
  })

  it('does not take a repository inside for a file of the outer one', async () => {
    const outer = make('top')
    make('top/Others/App')
    expect((await look(outer)).changes).toEqual([])
  })
})

describe('committing', () => {
  it('takes the chosen files and leaves the rest, staged or not', async () => {
    const root = make('r')
    put(join(root, 'a.txt'), 'changed')
    put(join(root, 'b.txt'), 'changed')
    put(join(root, 'c.txt'), 'changed')
    put(join(root, 'new one.txt'), 'new')
    put(join(root, '[odd]*.txt'), 'new')
    put(join(root, 'key.p8'), 'secret')
    sh(root, 'add', 'b.txt', 'key.p8')
    await commit(await look(root), await pick(root, 'a.txt', 'new one.txt', '[odd]*.txt'), 'Second\n\nbody', false)
    expect(inCommit(root)).toEqual(['A\t[odd]*.txt', 'A\tnew one.txt', 'M\ta.txt'])
    expect(sh(root, 'log', '-1', '--format=%B')).toBe('Second\n\nbody')
    expect((await look(root)).changes.map(({ kind, path }) => kind + path).sort()).toEqual(['Akey.p8', 'Mb.txt', 'Mc.txt'])
    expect(sh(root, 'diff', '--cached', '--name-only').split('\n')).toEqual(['b.txt', 'key.p8'])
  })

  it('commits deletions, staged and not, and moves', async () => {
    const root = make('r')
    rmSync(join(root, 'a.txt'))
    sh(root, 'rm', '-q', 'b.txt')
    sh(root, 'mv', 'c.txt', 'd.txt')
    const { changes } = await look(root)
    expect(changes.map(({ kind, path, from }) => [kind, path, from ?? ''].join()).sort()).toEqual(['D,a.txt,', 'D,b.txt,', 'R,d.txt,c.txt'])
    await commit(await look(root), changes, 'x', false)
    expect(sh(root, 'ls-files')).toBe('d.txt')
    expect((await look(root)).changes).toEqual([])
  })

  it('makes the first commit of a repository', async () => {
    const root = join(base, 'n')
    mkdirSync(root)
    sh(root, 'init', '-q')
    sh(root, 'config', 'user.email', 'a@b.c')
    sh(root, 'config', 'user.name', 'A')
    put(join(root, 'a.txt'), 'a')
    put(join(root, 'b.txt'), 'b')
    await commit(await look(root), await pick(root, 'a.txt'), 'x', false)
    expect(sh(root, 'ls-files')).toBe('a.txt')
  })

  it('amends: the message alone leaves what is staged where it was', async () => {
    const root = make('r')
    put(join(root, 'a.txt'), 'changed')
    sh(root, 'add', 'a.txt')
    await commit(await look(root), [], 'Renamed', true)
    expect(sh(root, 'log', '--format=%s')).toBe('Renamed')
    expect(sh(root, 'diff', '--cached', '--name-only')).toBe('a.txt')
    await commit(await look(root), await pick(root, 'a.txt'), 'With a', true)
    expect(sh(root, 'rev-list', '--count', 'HEAD')).toBe('1')
    expect((await look(root)).changes).toEqual([])
  })

  it('finishes a merge', async () => {
    const root = make('r')
    sh(root, 'switch', '-qc', 'side')
    put(join(root, 'a.txt'), 'side'); sh(root, 'commit', '-qam', 'side')
    sh(root, 'switch', '-q', 'main')
    put(join(root, 'a.txt'), 'main'); sh(root, 'commit', '-qam', 'main')
    expect(() => sh(root, 'merge', 'side')).toThrow()
    const repo = await look(root)
    expect([repo.unfinished, repo.changes]).toEqual(['merge', [{ path: 'a.txt', kind: 'C' }]])
    put(join(root, 'a.txt'), 'both')
    await commit(repo, repo.changes, 'merged', false)
    expect([(await look(root)).unfinished, sh(root, 'rev-list', '--count', 'HEAD')]).toEqual(['', '4'])
  })

  it('says what a hook said', async () => {
    const root = make('r')
    writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\necho lint failed >&2\nexit 1\n', { mode: 0o755 })
    put(join(root, 'a.txt'), 'x')
    await expect(commit(await look(root), await pick(root, 'a.txt'), 'x', false)).rejects.toThrow('lint failed')
  })
})

describe('rolling back', () => {
  it('restores the chosen alone, and hands the unversioned to the trash', async () => {
    const root = make('r')
    put(join(root, 'a.txt'), 'x')
    rmSync(join(root, 'b.txt'))
    renameSync(join(root, 'c.txt'), join(root, 'd.txt'))
    sh(root, 'add', 'c.txt', 'd.txt')
    put(join(root, 'new.txt'), 'x')
    put(join(root, 'added.txt'), 'x'); sh(root, 'add', 'added.txt')
    const repo = await look(root)
    const trash = await rollBack(repo, repo.changes.filter(({ path }) => path !== 'a.txt'))
    expect(trash.sort()).toEqual([join(root, 'd.txt'), join(root, 'new.txt')])
    expect(existsSync(join(root, 'b.txt')) && existsSync(join(root, 'c.txt'))).toBe(true)
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('x')
    expect(await pick(root, 'added.txt')).toEqual([{ path: 'added.txt', kind: 'U' }])
  })
})

describe('branches', () => {
  it('pushes to what it follows, or to a new one of its name, and only ever pulls forward', async () => {
    const root = make('r')
    sh(base, 'init', '-q', '--bare', 'remote.git')
    sh(root, 'remote', 'add', 'origin', join(base, 'remote.git'))
    const target = await pushTarget(await look(root))
    expect(target).toEqual({ remote: 'origin', branch: 'main', isNew: true })
    await push(root, target)
    expect((await look(root)).upstream).toBe('origin/main')
    sh(base, 'clone', '-q', '-b', 'main', 'remote.git', 'other')
    put(join(base, 'other/a.txt'), 'theirs')
    sh(join(base, 'other'), '-c', 'user.name=B', '-c', 'user.email=b@b.c', 'commit', '-qam', 'theirs')
    sh(join(base, 'other'), 'push', '-q')
    await pull(root)
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('theirs')
    sh(root, 'switch', '-qc', 'gone'); sh(root, 'push', '-q', 'origin', 'gone'); sh(root, 'switch', '-q', 'main'); sh(root, 'branch', '-qD', 'gone')
    await switchTo(root, { name: 'origin/gone', remote: true })
    expect((await branchesOf(root)).filter((one) => one.current).map(({ name, upstream }) => [name, upstream])).toEqual([['gone', 'origin/gone']])
  })

  it('carries changes over a switch they stand in the way of', async () => {
    const root = make('r')
    sh(root, 'switch', '-qc', 'side')
    put(join(root, 'a.txt'), 'side first\nline\nline\nline\n'); sh(root, 'commit', '-qam', 'side')
    sh(root, 'switch', '-q', 'main')
    put(join(root, 'a.txt'), 'a.txt\nline\nline\nline\nmine\n')
    const error = await switchTo(root, { name: 'side', remote: false }).catch((one) => one)
    expect(blockedByChanges(error)).toBe(true)
    await carryTo(root, 'side', () => switchTo(root, { name: 'side', remote: false }))
    expect([(await look(root)).branch, (await stashesOf(root)).length]).toEqual(['side', 0])
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toContain('mine')
  })

  it('stashes the chosen and brings the right one back', async () => {
    const root = make('r')
    put(join(root, 'a.txt'), 'x'); put(join(root, 'new.txt'), 'x'); put(join(root, 'b.txt'), 'x')
    await stash(await look(root), await pick(root, 'a.txt', 'new.txt'), 'one')
    expect((await look(root)).changes.map(({ path }) => path)).toEqual(['b.txt'])
    const [one] = await stashesOf(root)
    await stash(await look(root), await pick(root, 'b.txt'), 'two')
    await onStash(one!, 'pop')
    expect((await look(root)).changes.map(({ path }) => path).sort()).toEqual(['a.txt', 'new.txt'])
    expect((await stashesOf(root)).map(({ message }) => message)).toEqual(['two'])
  })
})

describe('secrets', () => {
  it('are known by name and kept from the model', async () => {
    expect(['AuthKey_D2.p8', 'x/.env', '.env.local', 'Certificates.p12'].every(looksSecret)).toBe(true)
    expect(['.env.example', 'key.ts', 'environment.ts'].some(looksSecret)).toBe(false)
    const root = make('r')
    put(join(root, '.env'), 'TOKEN=hidden'); put(join(root, 'a.txt'), 'visible')
    const repo = await look(root)
    const text = await describeChanges([{ repo, changes: repo.changes }], async (path) => readFileSync(path, 'utf8'))
    expect(text).toContain('visible')
    expect(text).not.toContain('hidden')
  })
})

describe('committing some changes of a file', () => {
  const numbered = Array.from({ length: 30 }, (_, at) => `line ${at}`)
  const start = async (root: string, file = 'a.txt') => {
    put(join(root, file), numbered.join('\n') + '\n')
    sh(root, 'add', '-A')
    sh(root, 'commit', '-qm', 'numbered')
  }
  const changed = () => { const now = [...numbered]; now[2] = 'TWO'; now.splice(10, 1); now.splice(20, 0, 'fresh', 'lines'); return now.join('\n') + '\n' }
  const namesIn = (old: string, now: string) => { const [left, right] = [linesOf(old), linesOf(now)]; return namesOf(compare(left, right).blocks, left, right) }
  const names = (root: string, file = 'a.txt') => namesIn(execFileSync('git', ['show', `HEAD:${file}`], { cwd: root, encoding: 'utf8' }), readFileSync(join(root, file), 'utf8'))
  const committed = (root: string, file = 'a.txt') => execFileSync('git', ['show', `HEAD:${file}`], { cwd: root, encoding: 'utf8' })

  it('takes those and leaves the rest, the file itself untouched', async () => {
    const root = make('one')
    await start(root)
    put(join(root, 'a.txt'), changed())
    const [, second, third] = names(root)
    expect(names(root)).toHaveLength(3)
    await commit(await look(root), await pick(root, 'a.txt'), 'part', false, { 'a.txt': [second!, third!] })
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe(changed())
    expect(committed(root)).toBe(changed().replace('TWO', 'line 2'))
    expect(sh(root, 'status', '--porcelain')).toBe('M a.txt')
    await commit(await look(root), await pick(root, 'a.txt'), 'rest', false)
    expect(sh(root, 'status', '--porcelain')).toBe('')
  })

  it('goes along with whole files, and not with what is staged besides', async () => {
    const root = make('one')
    await start(root)
    put(join(root, 'a.txt'), changed())
    put(join(root, 'new.txt'), 'new\n')
    rmSync(join(root, 'b.txt'))
    put(join(root, 'c.txt'), 'staged\n')
    sh(root, 'add', 'c.txt')
    await commit(await look(root), await pick(root, 'a.txt', 'b.txt', 'new.txt'), 'part', false, { 'a.txt': [names(root)[0]!] })
    expect(inCommit(root)).toEqual(['A\tnew.txt', 'D\tb.txt', 'M\ta.txt'])
    expect(sh(root, 'diff', '--cached', '--name-only')).toBe('c.txt')
    expect((await look(root)).changes.map(({ path }) => path).sort()).toEqual(['a.txt', 'c.txt'])
  })

  it('amends', async () => {
    const root = make('one')
    await start(root)
    put(join(root, 'a.txt'), changed())
    await commit(await look(root), await pick(root, 'a.txt'), 'amended', true, { 'a.txt': [names(root)[0]!] })
    expect(sh(root, 'log', '--format=%s').split('\n')).toEqual(['amended', 'first'])
    expect(committed(root)).toContain('TWO\n')
    expect(committed(root)).not.toContain('fresh')
  })

  it('keeps the mode, the Windows line ends and bytes that are not UTF-8', async () => {
    const root = make('one')
    sh(root, 'config', 'core.autocrlf', 'false')
    const old = Buffer.concat([Buffer.from('first\r\n'), Buffer.from([0xe9, 0x0d, 0x0a]), Buffer.from('a\r\nb\r\nc\r\nlast')])
    writeFileSync(join(root, 'run.sh'), old, { mode: 0o755 })
    sh(root, 'add', '-A')
    sh(root, 'commit', '-qm', 'bytes')
    const now = Buffer.concat([Buffer.from('FIRST\r\n'), Buffer.from([0xe9, 0x0d, 0x0a]), Buffer.from('a\r\nb\r\nc\r\nLAST')])
    writeFileSync(join(root, 'run.sh'), now)
    await commit(await look(root), await pick(root, 'run.sh'), 'part', false, { 'run.sh': [namesIn(old.toString(), now.toString())[0]!] })
    expect(execFileSync('git', ['show', 'HEAD:run.sh'], { cwd: root })).toEqual(Buffer.concat([Buffer.from('FIRST\r\n'), Buffer.from([0xe9, 0x0d, 0x0a]), Buffer.from('a\r\nb\r\nc\r\nlast')]))
    expect(sh(root, 'ls-tree', 'HEAD', 'run.sh')).toMatch(/^100755/)
  })

  it('refuses, and commits nothing, when a ticked change is no longer what it was', async () => {
    const root = make('one')
    await start(root)
    put(join(root, 'a.txt'), changed())
    const [first] = names(root)
    put(join(root, 'a.txt'), changed().replace('TWO', 'SECOND'))
    await expect(commit(await look(root), await pick(root, 'a.txt'), 'part', false, { 'a.txt': [first!] })).rejects.toThrow('tick them again')
    expect(sh(root, 'log', '-1', '--format=%s')).toBe('numbered')
  })

  it('lets a hook see only what is being committed, and stop it', async () => {
    const root = make('one')
    await start(root)
    put(join(root, 'a.txt'), changed())
    put(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\ngit diff --cached > seen.diff\nexit 1\n')
    chmodSync(join(root, '.git/hooks/pre-commit'), 0o755)
    await expect(commit(await look(root), await pick(root, 'a.txt'), 'part', false, { 'a.txt': [names(root)[0]!] })).rejects.toThrow()
    const seen = readFileSync(join(root, 'seen.diff'), 'utf8')
    expect(seen).toContain('+TWO')
    expect(seen).not.toContain('fresh')
    expect(sh(root, 'diff', '--cached', '--name-only')).toBe('')
  })

  it('shows a model only the ticked ones', async () => {
    const root = make('one')
    await start(root)
    put(join(root, 'a.txt'), changed())
    const text = await describeChanges([{ repo: await look(root), changes: await pick(root, 'a.txt'), parts: { 'a.txt': [names(root)[0]!] } }], async () => '')
    expect(text).toContain('+TWO')
    expect(text).not.toContain('fresh')
  })
})
