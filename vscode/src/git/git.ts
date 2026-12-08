import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative, sep } from 'node:path'
import { childEnv } from '../cli'
import { compare, linesOf, type Block } from './compare'

/**
 * Git itself, with nothing of the editor in it: the repositories of a folder however deep they lie, and what is done to
 * them. VS Code's own Git looks one folder down and knows a repository at a time - hence this rather than its API.
 */

/** M changed, A added, D deleted, R moved, C in conflict, U unversioned. */
export type Kind = 'M' | 'A' | 'D' | 'R' | 'C' | 'U'
export interface Change { path: string; kind: Kind; from?: string }
export interface Repo {
  root: string
  name: string
  /** A branch's name, or the short commit a detached head stands on. */
  branch: string
  detached: boolean
  /** The commit under the changes; empty before the first one. */
  head: string
  upstream: string
  ahead: number
  behind: number
  /** What was begun and stopped halfway. */
  unfinished: '' | 'merge' | 'rebase' | 'cherry-pick' | 'revert'
  changes: Change[]
  error?: string
}
export interface Branch { name: string; remote: boolean; upstream: string; track: string; when: string; current: boolean; worktree: string }
export interface Stash { root: string; repo: string; ref: string; sha: string; message: string; when: string }

export class GitError extends Error {
  constructor(readonly said: string, readonly code: number) { super(said.trim().split('\n').slice(0, 4).join('\n') || `git exited with ${code}`) }
}

interface Options { input?: string | Buffer; timeout?: number; /** Another index than the repository's own. */ index?: string }

/** Paths are never patterns, questions are never asked - there is nobody at a terminal - and looking takes no locks. */
const ENV = { GIT_LITERAL_PATHSPECS: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', LC_ALL: 'C.UTF-8', LANGUAGE: 'en' }

export const git = async (root: string, args: string[], options?: Options): Promise<string> => (await bytes(root, args, options)).toString('utf8')

const bytes = (root: string, args: string[], { input, timeout = 60_000, index }: Options = {}): Promise<Buffer> =>
  new Promise((done, fail) => {
    const env = childEnv(ENV)
    // Left by a git that started this very process: they would send every command to its repository.
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[key]
    if (index) env['GIT_INDEX_FILE'] = index
    const child = spawn('git', args, { cwd: root, env, windowsHide: true })
    const out: Buffer[] = []
    let said = ''
    const timer = setTimeout(() => { said += '\nIt took too long and was stopped.'; child.kill() }, timeout)
    child.stdout.on('data', (data: Buffer) => out.push(data))
    child.stderr.on('data', (data: Buffer) => { said = (said + data).slice(-20_000) })
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? '')
    child.on('error', (error) => { clearTimeout(timer); fail(new GitError(error.message, -1)) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const all = Buffer.concat(out)
      if (code === 0) done(all)
      else fail(new GitError(said.trim() || all.toString('utf8'), code ?? -1))
    })
  })

const quietly = async (root: string, args: string[]): Promise<string> => { try { return await git(root, args) } catch { return '' } }

const queues = new Map<string, Promise<unknown>>()
/** What changes a repository waits for what is changing it: two at once fight over its index. */
export const alone = <T>(root: string, work: () => Promise<T>): Promise<T> => {
  const next = (queues.get(root) ?? Promise.resolve()).then(work, work)
  queues.set(root, next.catch(() => {}))
  return next
}

export const eachOf = async <T, R>(items: T[], work: (item: T) => Promise<R>, atOnce = 6): Promise<R[]> => {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length) { const at = next++; results[at] = await work(items[at]!) }
  }))
  return results
}

// --- Finding the repositories ---------------------------------------------------

const DEPTH = 5
const MOST_FOLDERS = 8000
const NOT_INSIDE = new Set(['node_modules', 'bower_components', 'vendor', 'Pods', 'dist', 'build', 'out', 'target', 'coverage', 'venv', '__pycache__', 'DerivedData'])

export const findRepos = async (folders: string[]): Promise<string[]> => {
  const found = new Set<string>()
  let looked = 0
  for (const folder of folders) {
    const above = (await quietly(folder, ['rev-parse', '--show-toplevel'])).trim()
    if (above) found.add(above)
    let level = [folder]
    for (let depth = 0; depth <= DEPTH && level.length > 0; depth++) {
      const below: string[] = []
      for (const dir of level) {
        if (++looked > MOST_FOLDERS) break
        let entries
        try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
        if (entries.some((one) => one.name === '.git') && dir !== folder) found.add(dir)
        for (const one of entries) if (one.isDirectory() && !one.name.startsWith('.') && !NOT_INSIDE.has(one.name)) below.push(join(dir, one.name))
      }
      level = below
    }
  }
  return [...found].sort((a, b) => basename(a).localeCompare(basename(b)))
}

/** The repository a file belongs to: the innermost, since they lie inside one another. */
export const repoOf = (roots: string[], path: string): string | undefined =>
  roots.filter((root) => path === root || path.startsWith(root + sep)).sort((a, b) => b.length - a.length)[0]

// --- Looking --------------------------------------------------------------------

const MOST_CHANGES = 3000

export const parseStatus = (text: string): Pick<Repo, 'branch' | 'detached' | 'head' | 'upstream' | 'ahead' | 'behind' | 'changes'> => {
  const state = { branch: '', detached: false, head: '', upstream: '', ahead: 0, behind: 0 }
  const changes = new Map<string, Change>()
  const parts = text.split('\0')
  const after = (line: string, spaces: number): string => line.split(' ').slice(spaces).join(' ')
  for (let at = 0; at < parts.length; at++) {
    const line = parts[at]!
    if (line.startsWith('# branch.oid ')) state.head = line.slice(13) === '(initial)' ? '' : line.slice(13)
    else if (line.startsWith('# branch.head ')) state.branch = line.slice(14)
    else if (line.startsWith('# branch.upstream ')) state.upstream = line.slice(18)
    else if (line.startsWith('# branch.ab ')) {
      const [, ahead, behind] = /\+(\d+) -(\d+)/.exec(line) ?? []
      state.ahead = Number(ahead ?? 0)
      state.behind = Number(behind ?? 0)
    } else if (line.startsWith('1 ')) {
      const xy = line.slice(2, 4)
      const path = after(line, 8)
      changes.set(path, { path, kind: xy.includes('D') ? 'D' : xy[0] === 'A' || xy[1] === 'A' ? 'A' : 'M' })
    } else if (line.startsWith('2 ')) {
      const path = after(line, 9)
      const from = parts[++at] ?? ''
      changes.set(path, line[2] === 'R' || line[3] === 'R' ? { path, kind: 'R', from } : { path, kind: 'A' })
    } else if (line.startsWith('u ')) {
      const path = after(line, 10)
      changes.set(path, { path, kind: 'C' })
    } else if (line.startsWith('? ') && !line.endsWith('/')) {
      // A folder here is a repository of its own, and those are listed by themselves. A file both deleted and there
      // was taken out of the index alone.
      const path = line.slice(2)
      changes.set(path, { path, kind: changes.has(path) ? 'M' : 'U' })
    }
  }
  if (state.branch === '(detached)') { state.detached = true; state.branch = state.head.slice(0, 8) }
  return { ...state, changes: [...changes.values()].slice(0, MOST_CHANGES) }
}

const gitDirs = new Map<string, string>()
const unfinishedIn = async (root: string): Promise<Repo['unfinished']> => {
  let dir = gitDirs.get(root)
  if (!dir) gitDirs.set(root, dir = (await quietly(root, ['rev-parse', '--absolute-git-dir'])).trim())
  const has = (name: string) => existsSync(join(dir!, name))
  return has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : ''
}

export const look = async (root: string): Promise<Repo> => {
  const name = basename(root)
  try {
    const text = await git(root, ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', '--ignore-submodules=dirty'])
    return { root, name, ...parseStatus(text), unfinished: await unfinishedIn(root) }
  } catch (error) {
    return { root, name, branch: '', detached: false, head: '', upstream: '', ahead: 0, behind: 0, unfinished: '', changes: [], error: (error as Error).message }
  }
}

export const branchesOf = async (root: string): Promise<Branch[]> => {
  const format = ['%(refname)', '%(upstream:short)', '%(upstream:track,nobracket)', '%(committerdate:relative)', '%(HEAD)', '%(worktreepath)', '%(symref)'].join('%00')
  return (await git(root, ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads', 'refs/remotes']))
    .split('\n').filter(Boolean).map((line) => line.split('\0'))
    .filter(([, , , , , , symref]) => !symref)
    .map(([ref = '', upstream = '', track = '', when = '', head = '', worktree = '']) => {
      const remote = ref.startsWith('refs/remotes/')
      return { name: ref.slice(remote ? 13 : 11), remote, upstream, track, when, current: head === '*', worktree: worktree === root ? '' : worktree }
    })
}

/** The branches stood on lately, the latest first. */
export const recentOf = async (root: string): Promise<string[]> => {
  const moves = (await quietly(root, ['reflog', '--format=%gs', '-n', '200', 'HEAD'])).split('\n')
  return [...new Set(moves.flatMap((line) => {
    const moved = /^checkout: moving from (\S+) to (\S+)$/.exec(line)
    return moved ? [moved[2]!, moved[1]!] : []
  }))]
}

export const tagsOf = async (root: string): Promise<string[]> =>
  (await quietly(root, ['for-each-ref', '--sort=-creatordate', '--count=200', '--format=%(refname:short)', 'refs/tags'])).split('\n').filter(Boolean)

export const lastMessage = async (root: string): Promise<string> => (await quietly(root, ['log', '-1', '--format=%B'])).trim()

export const isPushed = async (root: string): Promise<boolean> => (await quietly(root, ['branch', '-r', '--contains', 'HEAD'])).trim() !== ''

export const fileAt = (root: string, ref: string, path: string): Promise<string> => quietly(root, ['show', `${ref}:${path}`])

// --- Changing -------------------------------------------------------------------

const list = (paths: string[]): string => paths.join('\0')
const fromList = ['--pathspec-from-file=-', '--pathspec-file-nul']
/** A moved file is two paths to git: where it went and where it is gone from. */
const pathsOf = (changes: Change[]): string[] => changes.flatMap(({ path, from }) => (from ? [path, from] : [path]))

// Some of a file's changes and not the others

/** The changes of a file that are to be committed, each by what it is rather than by where: the file goes on being written. */
export type Parts = Record<string, string[]>

export const namesOf = (blocks: Block[], left: string[], right: string[]): string[] => {
  const seen = new Map<string, number>()
  return blocks.map(({ l0, l1, r0, r1 }) => {
    const name = createHash('sha1').update(JSON.stringify([left.slice(l0, l1), right.slice(r0, r1)])).digest('hex').slice(0, 16)
    const times = (seen.get(name) ?? 0) + 1
    seen.set(name, times)
    return `${name}-${times}`
  })
}

/** A conflict is settled whole, and a file that came, went or moved did so whole. */
export const canPart = (repo: Repo, change: Change): boolean => change.kind === 'M' && !repo.unfinished

const partOf = async (root: string, path: string, wanted: string[]): Promise<{ mode: string; text: Buffer; said: string }> => {
  const mode = /^(100\d+) blob /.exec(await quietly(root, ['ls-tree', 'HEAD', '--', path]))?.[1]
  if (!mode) throw new GitError(`${path} can only be committed whole.`, 1)
  // Both as git keeps them, whatever it does to line ends on the way to the disk.
  const old = await bytes(root, ['cat-file', 'blob', `HEAD:${path}`])
  const now = await bytes(root, ['cat-file', 'blob', (await git(root, ['hash-object', '-w', '--', path])).trim()])
  const [left, right] = [linesOf(old.toString('utf8')), linesOf(now.toString('utf8'))]
  const { blocks } = compare(left, right)
  const names = namesOf(blocks, left, right)
  if (wanted.some((one) => !names.includes(one))) throw new GitError(`${path} has changed since its changes were ticked. Open its difference and tick them again.`, 1)
  // Byte for byte: what a file is written in is not always UTF-8.
  const [before, after] = [old.toString('latin1').split('\n'), now.toString('latin1').split('\n')]
  const out: string[] = []
  let said = ''
  let at = 0
  blocks.forEach(({ l0, l1, r0, r1 }, one) => {
    if (!wanted.includes(names[one]!)) return
    out.push(...before.slice(at, l0), ...after.slice(r0, r1))
    at = l1
    said += `@@ line ${r0 + 1} @@\n${left.slice(Math.max(0, l0 - 3), l0).map((line) => ` ${line}\n`).join('')}${left.slice(l0, l1).map((line) => `-${line}\n`).join('')}${right.slice(r0, r1).map((line) => `+${line}\n`).join('')}`
  })
  return { mode, text: Buffer.from([...out, ...before.slice(at)].join('\n'), 'latin1'), said }
}

/** Made in an index of its own: the files stay as they are, and so does all that is staged besides. */
const commitParts = async ({ root }: Repo, changes: Change[], parts: Parts, how: string[], folder: string): Promise<void> => {
  const index = join(folder, 'index')
  await git(root, ['read-tree', 'HEAD'], { index })
  const whole = pathsOf(changes.filter(({ path }) => !parts[path]))
  const there = whole.filter((path) => existsSync(join(root, path)))
  const gone = whole.filter((path) => !there.includes(path))
  if (there.length > 0) await git(root, ['add', '--force', ...fromList], { index, input: list(there) })
  if (gone.length > 0) await git(root, ['rm', '-q', '--cached', '--ignore-unmatch', ...fromList], { index, input: list(gone) })
  for (const { path } of changes) {
    const wanted = parts[path]
    if (!wanted) continue
    const { mode, text } = await partOf(root, path, wanted)
    const sha = (await git(root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: text })).trim()
    await git(root, ['update-index', '--cacheinfo', `${mode},${sha},${path}`], { index })
  }
  await git(root, how, { index, timeout: 600_000 })
  // It is committed by now, whatever comes of this: the repository's own index learns of it.
  await git(root, ['reset', '-q', ...fromList], { input: list(pathsOf(changes)) }).catch(() => {})
}

/** Exactly these files, or these parts of them, and nothing else, whatever the index holds besides. */
export const commit = (repo: Repo, changes: Change[], message: string, amend: boolean, parts: Parts = {}): Promise<void> => alone(repo.root, async () => {
  const { root, head, unfinished } = repo
  const paths = pathsOf(changes)
  const there = paths.filter((path) => existsSync(join(root, path)))
  const folder = await mkdtemp(join(tmpdir(), 'commit-'))
  const file = join(folder, 'message')
  try {
    await writeFile(file, message)
    const how = ['commit', '--cleanup=strip', '-F', file, ...(amend ? ['--amend'] : [])]
    if (changes.some(({ path }) => parts[path])) {
      const not = changes.find((one) => parts[one.path] && !canPart(repo, one))
      if (not) throw new GitError(`${not.path} can only be committed whole now. Tick the file itself.`, 1)
      await commitParts(repo, changes, parts, how, folder)
      return
    }
    if (unfinished === 'merge') {
      // Git commits a merge whole. The files are said to be resolved as they stand.
      if (paths.length > 0) await git(root, ['add', '-A', ...fromList], { input: list(paths) })
      await git(root, how, { timeout: 600_000 })
      return
    }
    // Back out of the index first: a file deleted there is one `commit --only` cannot find.
    if (head && paths.length > 0) await git(root, ['reset', '-q', ...fromList], { input: list(paths) })
    if (there.length > 0) await git(root, ['add', '--force', ...fromList], { input: list(there) })
    await git(root, [...how, '--only', ...(paths.length > 0 ? fromList : [])], { input: list(paths), timeout: 600_000 })
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

/** As they were in the last commit. Files git knows nothing of are the caller's to put in the trash, and returned. */
export const rollBack = (repo: Repo, changes: Change[]): Promise<string[]> => alone(repo.root, async () => {
  const trash = changes.filter(({ kind }) => kind === 'U' || kind === 'R').map(({ path }) => join(repo.root, path))
  const known = changes.filter(({ kind }) => kind !== 'U')
  const added = known.filter(({ kind }) => kind === 'A').map(({ path }) => path)
  const moved = known.filter(({ kind }) => kind === 'R').map(({ path }) => path)
  const back = known.filter(({ kind }) => kind !== 'A').map(({ path, from }) => from ?? path)
  // What was added is only no longer added: there is nothing to bring it back from.
  const out = [...added, ...moved]
  if (out.length > 0) await git(repo.root, repo.head ? ['reset', '-q', ...fromList] : ['rm', '--cached', '-q', ...fromList], { input: list(out) })
  if (back.length > 0) await git(repo.root, ['restore', '--source=HEAD', '--staged', '--worktree', ...fromList], { input: list(back) })
  return trash
})

export interface PushTarget { remote: string; branch: string; isNew: boolean }

export const pushTarget = async (repo: Repo): Promise<PushTarget> => {
  if (repo.detached) throw new GitError('It stands on a commit rather than on a branch, so there is nothing to push to.', 1)
  const remote = (await quietly(repo.root, ['config', `branch.${repo.branch}.remote`])).trim()
  const merge = (await quietly(repo.root, ['config', `branch.${repo.branch}.merge`])).trim()
  if (remote && remote !== '.' && merge) return { remote, branch: merge.replace('refs/heads/', ''), isNew: !repo.upstream }
  const remotes = (await quietly(repo.root, ['remote'])).split('\n').filter(Boolean)
  const first = remotes.includes('origin') ? 'origin' : remotes[0]
  if (!first) throw new GitError('It has no remote to push to.', 1)
  return { remote: first, branch: repo.branch, isNew: true }
}

/** Never by force: what the remote has and this does not is somebody's work. */
export const push = (root: string, { remote, branch, isNew }: PushTarget): Promise<string> =>
  alone(root, () => git(root, ['push', ...(isNew ? ['-u'] : []), remote, `HEAD:refs/heads/${branch}`], { timeout: 600_000 }))

/** What there is to push, newest first. */
export const unpushed = async (repo: Repo): Promise<string[]> =>
  (await quietly(repo.root, ['log', '--format=%s', '-n', '50', ...(repo.upstream ? ['@{upstream}..HEAD'] : ['HEAD', '--not', '--remotes'])])).split('\n').filter(Boolean)

export const fetchAll = (root: string): Promise<string> => alone(root, () => git(root, ['fetch', '--all', '--prune'], { timeout: 300_000 }))
/** Only forward: what went two ways is the person's to bring together. */
export const pull = (root: string): Promise<string> => alone(root, () => git(root, ['pull', '--ff-only'], { timeout: 300_000 }))

export const switchTo = (root: string, branch: Pick<Branch, 'name' | 'remote'>): Promise<string> => alone(root, async () => {
  if (!branch.remote) return git(root, ['switch', branch.name])
  const local = branch.name.slice(branch.name.indexOf('/') + 1)
  const known = await quietly(root, ['rev-parse', '--verify', '-q', `refs/heads/${local}`])
  return git(root, known ? ['switch', local] : ['switch', '-c', local, '--track', branch.name])
})

export const blockedByChanges = (error: unknown): boolean =>
  error instanceof GitError && /local changes to the following files would be overwritten/i.test(error.said)

/** Set aside, moved, brought back. False when bringing back did not work: then they wait in the stash. */
export const carryTo = async (root: string, what: string, move: () => Promise<unknown>): Promise<boolean> => {
  const top = () => quietly(root, ['rev-parse', '-q', '--verify', 'refs/stash'])
  const before = await top()
  await alone(root, () => git(root, ['stash', 'push', '-m', `Before switching to ${what}`]))
  const stashed = (await top()) !== before
  const back = async () => { if (stashed) await alone(root, () => git(root, ['stash', 'pop'])) }
  try { await move() } catch (error) { await back(); throw error }
  try { await back(); return true } catch { return false }
}

export const stashesOf = async (root: string): Promise<Stash[]> =>
  (await quietly(root, ['stash', 'list', '--format=%gd%x00%H%x00%gs%x00%cr'])).split('\n').filter(Boolean).map((line) => {
    const [ref = '', sha = '', message = '', when = ''] = line.split('\0')
    return { root, repo: basename(root), ref, sha, message: message.replace(/^(WIP on|On) [^:]+: /, ''), when }
  })

export const stash = (repo: Repo, changes: Change[], message: string): Promise<string> =>
  alone(repo.root, () => git(repo.root, ['stash', 'push', ...(changes.some(({ kind }) => kind === 'U') ? ['-u'] : []), '-m', message, ...fromList], { input: list(pathsOf(changes)) }))

/** Found again by its commit: the numbers shift whenever another is made or dropped. */
export const onStash = (stash: Stash, what: 'apply' | 'pop' | 'drop'): Promise<string> => alone(stash.root, async () => {
  const now = (await stashesOf(stash.root)).find(({ sha }) => sha === stash.sha)
  if (!now) throw new GitError('This stash is no longer there.', 1)
  return git(stash.root, ['stash', what, now.ref])
})

// --- For a message written by a model -------------------------------------------

/** Never shown to a model, and asked about before they are committed. */
export const looksSecret = (path: string): boolean =>
  /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.netrc|credentials(\.json)?)$|\.(pem|p8|p12|pfx|key|keystore|jks|mobileprovision)$/i.test(path)

const MOST_DIFF = 60_000
const MOST_FILE = 12_000

export const describe = async (picked: { repo: Repo; changes: Change[]; parts?: Parts }[], read: (path: string) => Promise<string>): Promise<string> => {
  let text = ''
  for (const { repo, changes, parts } of picked) {
    text += `\n# Repository ${repo.name} (branch ${repo.branch})\nLatest commit subjects: ${(await quietly(repo.root, ['log', '-8', '--format=%s'])).trim().split('\n').join(' | ')}\n`
    for (const change of changes) {
      text += `\n## ${change.kind} ${change.from ? `${change.from} -> ` : ''}${change.path}\n`
      if (looksSecret(change.path) || (change.from && looksSecret(change.from)) || text.length > MOST_DIFF) continue
      const wanted = parts?.[change.path]
      const body = wanted ? (await partOf(repo.root, change.path, wanted)).said : change.kind === 'U' ? await read(join(repo.root, change.path)).catch(() => '')
        : await quietly(repo.root, ['diff', '--no-ext-diff', '--no-color', '-M', ...(repo.head ? ['HEAD'] : ['--cached']), '--', ...pathsOf([change])])
      text += body.includes('\0') ? '(binary)\n' : body.slice(0, MOST_FILE) + (body.length > MOST_FILE ? '\n(cut)\n' : '\n')
    }
  }
  return text
}

export const shown = (folder: string, path: string): string => relative(folder, path) || basename(path)
