import type { Json } from '../platform'

/**
 * What the main thread of a run may do, as code rather than as a sentence in a prompt: it reads the project to
 * check what a card claims, and everything that writes to the disk is a card's. A port of HeadFence.kt, rule
 * for rule - a change here belongs there too.
 *
 * A list of allowed first words, not of forbidden ones: a shell always has one more way to write. Each link of
 * a chain is judged on its own, because `ls && rm -rf .` begins with an allowed word.
 */

export interface Verdict { ok: boolean; why: string }

const yes: Verdict = { ok: true, why: '' }
const no = (why: string): Verdict => ({ ok: false, why })

const ALLOWED = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df', 'pwd', 'which', 'whereis', 'type', 'echo', 'printf', 'date', 'basename', 'dirname',
  'realpath', 'readlink', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'fd', 'sort', 'uniq', 'cut', 'tr', 'column', 'diff', 'jq', 'yq', 'awk',
  'sed', 'git', 'gh', 'hg', 'svn', 'node', 'npm', 'pnpm', 'yarn', 'npx', 'python', 'python3', 'pip', 'pip3', 'uv', 'poetry', 'go', 'cargo', 'rustc',
  'java', 'javac', 'gradle', './gradlew', 'gradlew', 'mvn', 'make', 'dotnet', 'ruby', 'bundle', 'rake', 'php', 'composer', 'swift', 'kotlinc', 'tsc',
  'eslint', 'prettier', 'pytest', 'jest', 'vitest', 'ctest', 'docker', 'kubectl', 'curl', 'true',
])

/** Programs that read by default and write on request. */
const REFUSED_SUBCOMMANDS = new Map<string, string[]>([
  ['git', ['commit', 'push', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'restore', 'clean', 'add', 'rm', 'mv', 'apply', 'am', 'cherry-pick', 'revert', 'stash', 'tag', 'branch', 'pull', 'fetch', 'clone', 'init', 'gc', 'prune', 'filter-branch', 'worktree', 'submodule', 'config', 'remote']],
  ['gh', ['pr', 'issue', 'release', 'repo', 'api', 'workflow', 'gist', 'secret', 'auth']],
  ['npm', ['install', 'i', 'ci', 'publish', 'link', 'uninstall', 'update', 'version']],
  ['pnpm', ['install', 'i', 'add', 'remove', 'publish', 'link', 'update']],
  ['yarn', ['install', 'add', 'remove', 'publish', 'link', 'upgrade']],
  ['docker', ['run', 'exec', 'build', 'rm', 'rmi', 'push', 'compose', 'cp', 'load', 'commit']],
  ['kubectl', ['apply', 'delete', 'create', 'patch', 'edit', 'exec', 'scale', 'rollout']],
  ['pip', ['install', 'uninstall', 'download', 'wheel']],
  ['pip3', ['install', 'uninstall', 'download', 'wheel']],
  ['uv', ['add', 'remove', 'sync', 'lock', 'install', 'venv', 'pip']],
  ['poetry', ['add', 'remove', 'install', 'update', 'lock', 'publish', 'build']],
  ['bundle', ['install', 'add', 'remove', 'update']],
  ['composer', ['install', 'require', 'remove', 'update', 'dump-autoload']],
  ['cargo', ['install', 'publish', 'add', 'remove', 'new', 'init', 'fix', 'clean']],
  ['go', ['install', 'get', 'mod', 'work', 'generate', 'clean']],
  ['dotnet', ['add', 'remove', 'new', 'publish', 'pack', 'clean', 'nuget']],
])

/** Options that take the next word with them, so that it is not mistaken for the subcommand. */
const VALUE_OPTIONS = new Map<string, string[]>([
  ['git', ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']],
  ['gh', ['-R', '--repo']],
  ['npm', ['-C', '--prefix', '-w', '--workspace', '--userconfig', '--globalconfig', '--registry', '--cache', '--loglevel']],
  ['pnpm', ['-C', '--dir', '-F', '--filter', '--store-dir', '--registry', '--loglevel', '--config']],
  ['yarn', ['--cwd', '--registry', '--cache-folder', '--modules-folder']],
  ['docker', ['-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey']],
  ['kubectl', ['-n', '--namespace', '--context', '--cluster', '--user', '--kubeconfig', '-s', '--server', '--token', '--as', '--as-group', '--request-timeout', '--cache-dir', '-v', '--v']],
  ['pip', ['--cache-dir', '--log', '--proxy', '--timeout', '--retries', '--exists-action', '--cert', '--client-cert', '--python']],
  ['pip3', ['--cache-dir', '--log', '--proxy', '--timeout', '--retries', '--exists-action', '--cert', '--client-cert', '--python']],
  ['uv', ['--directory', '--project', '--config-file', '--cache-dir', '--python', '--color', '--index-url', '--offline']],
  ['poetry', ['-C', '--directory', '-P', '--project']],
  ['bundle', ['--gemfile']],
  ['composer', ['-d', '--working-dir']],
  ['cargo', ['-Z', '--config', '--color', '--manifest-path']],
  ['go', ['-C']],
  ['dotnet', ['--verbosity', '-v']],
])

interface Flags { short: string; long: string[] }

/** Flags that turn a reading program into a writing one, wherever in the command they stand. */
const REFUSED_FLAGS = new Map<string, Flags>([
  ['sed', { short: 'i', long: ['--in-place'] }],
  ['yq', { short: 'i', long: ['--inplace', '--in-place'] }],
  ['find', { short: '', long: ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls'] }],
  ['fd', { short: 'xX', long: ['--exec', '--exec-batch'] }],
  ['curl', { short: 'oOTD', long: ['--output', '--output-dir', '--remote-name', '--remote-name-all', '--create-dirs', '--upload-file', '--dump-header', '--trace', '--trace-ascii', '--config'] }],
  ['node', { short: 'ep', long: ['--eval', '--print', '--input-type'] }],
  ['python', { short: 'c', long: [] }],
  ['python3', { short: 'c', long: [] }],
  ['ruby', { short: 'e', long: [] }],
  ['php', { short: 'r', long: [] }],
])

/** Here to run the project's own checks, so a program of the main thread's own is refused both ways in. */
const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'php'])
const ASKING = new Set(['--version', '-v', '-V', '--help', '-h'])
const WRITING = ['>', '>>', '$(', '`', '<<']

export const judge = (tool: string, input: Json): Verdict =>
  tool === 'Bash'
    ? judgeCommand(typeof input['command'] === 'string' ? input['command'] : '')
    : no(`${tool} is not yours to use: you are the main thread of this run, and doing the work is a card's job. Ask a card for it, or say so in your verdict.`)

export const judgeCommand = (command: string): Verdict => {
  if (!command.trim()) return no('Refused: there is no command here to judge.')
  for (const mark of WRITING) {
    if (command.includes(mark)) return no(`Refused: \`${mark}\` in a command is a way to write or to run something unseen, and the main thread of a run does not write. Ask a card to do it.`)
  }

  for (const piece of command.split(/&&|\|\||;|&|\||\n/)) {
    const words = piece.trim().split(/\s+/).filter(Boolean)
    const first = words[0]
    if (!first) continue
    const program = first.slice(first.lastIndexOf('/') + 1) || first
    if (!ALLOWED.has(program)) {
      return no(`Refused: \`${program}\` is not on the list of things the main thread of a run may run. You may read the project, ask git questions and run its tests and linters; anything that changes the project is a card's job.`)
    }

    const rest = words.slice(1)
    // `python3 -m pip install` is pip, not python3.
    const module = INTERPRETERS.has(program) ? moduleOf(rest) : undefined
    const judged = module ?? program
    const refused = REFUSED_SUBCOMMANDS.get(judged)
    if (refused) {
      const subcommand = subcommandOf(judged, module ? rest.slice(rest.indexOf('-m') + 2) : rest)
      if (subcommand && refused.includes(subcommand)) {
        return no(`Refused: \`${judged} ${subcommand}\` changes something, and the main thread of a run does not. Ask a card to do it, or say so in your verdict.`)
      }
    }

    const flags = REFUSED_FLAGS.get(program)
    const flag = flags && rest.find((word) => writes(word, flags))
    if (flag) {
      return no(`Refused: \`${program} ${flag}\` writes, runs or downloads something, and the main thread of a run does none of those. Ask a card to do it, or say so in your verdict.`)
    }

    const pointed = rest.some((word) => (word !== '-' && !word.startsWith('-')) || ASKING.has(word))
    if (INTERPRETERS.has(program) && !pointed) {
      return no(`Refused: \`${program}\` with nothing to run reads its program from the pipe, which is a way of running code nobody judged. Point it at one of the project's own files or tasks.`)
    }
    if (program === 'awk' && rest.some((word) => word.includes('system('))) {
      return no('Refused: `system(` in an awk program runs a command nobody judged. Read the text with it, and ask a card for anything that has to change.')
    }
  }
  return yes
}

const subcommandOf = (program: string, words: string[]): string | undefined => {
  const carriers = VALUE_OPTIONS.get(program) ?? []
  for (let at = 0; at < words.length; at++) {
    const word = words[at]!
    if (!word.startsWith('-')) return word.toLowerCase()
    if (!word.includes('=') && carriers.includes(word)) at++
  }
  return undefined
}

const moduleOf = (words: string[]): string | undefined => {
  const at = words.indexOf('-m')
  const name = at >= 0 ? words[at + 1] : undefined
  return name && !name.startsWith('-') ? name.split('.')[0]!.toLowerCase() || undefined : undefined
}

const writes = (word: string, flags: Flags): boolean => {
  if (!word.startsWith('-') || word === '-') return false
  if (word.startsWith('--')) return flags.long.includes(word.split('=')[0]!)
  if (flags.long.includes(word)) return true
  // Short flags come in one cluster, with a value glued on after a dot or an equals sign: -ni, -i.bak.
  return [...word.slice(1).split(/[.=]/)[0]!].some((letter) => flags.short.includes(letter))
}
