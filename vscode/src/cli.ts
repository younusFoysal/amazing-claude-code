import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import type { Json } from './platform'

const windows = process.platform === 'win32'

export const claudeHome = (): string => process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude')

/** Where the global config lives: beside the home by default, inside it when the home is moved. */
export const globalConfig = (): Json =>
  readJson(process.env['CLAUDE_CONFIG_DIR'] ? join(claudeHome(), '.claude.json') : join(homedir(), '.claude.json'))

export const readJson = (path: string): Json => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) ?? {}
  } catch {
    return {}
  }
}

const runnable = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, windows ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

let shellPath: string | undefined

/**
 * The person's own PATH. An editor started from the Dock has the system's, without Homebrew, nvm and the
 * rest - so neither the CLI nor what it runs would be found. Asked of the login shell once, between marks:
 * a profile is free to print whatever it likes around it.
 */
const loginPath = (): string => {
  if (shellPath !== undefined) return shellPath
  shellPath = process.env['PATH'] ?? ''
  if (windows) return shellPath
  const asked = spawnSync(process.env['SHELL'] || '/bin/sh', ['-ilc', 'printf "__ACC__%s__ACC__" "$PATH"'], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  })
  const found = /__ACC__(.*?)__ACC__/s.exec(asked.stdout ?? '')?.[1]
  if (found && found.includes('/')) shellPath = [...new Set([...found.split(':'), ...shellPath.split(':')])].join(':')
  return shellPath
}

export const childEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // On Windows the variable is spelled Path, and two spellings of it in one block are a coin toss.
  if (!windows) env['PATH'] = loginPath()
  // Left over when the editor itself was started by an agent, or by Electron: either changes what the CLI is.
  for (const key of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS']) {
    delete env[key]
  }
  return { ...env, ...extra }
}

export interface Executable {
  /** What the person sees and may set by hand. */
  path: string
  command: string
  prefix: string[]
}

/** A batch file would hand our arguments to cmd.exe, so the program behind it is started instead. */
const unwrap = (path: string): Executable | undefined => {
  if (!/\.(cmd|bat|ps1)$/i.test(path)) return { path, command: path, prefix: [] }
  const packageDir = join(dirname(path), 'node_modules', '@anthropic-ai', 'claude-code')
  for (const exe of [join(packageDir, 'bin', 'claude.exe'), join(packageDir, 'claude.exe')]) {
    if (existsSync(exe)) return { path, command: exe, prefix: [] }
  }
  const script = join(packageDir, 'cli.js')
  return existsSync(script) ? { path, command: 'node', prefix: [script] } : undefined
}

export const findClaude = (configured: string): { found?: Executable; searched: string[] } => {
  const home = homedir()
  const names = windows ? ['claude.exe', 'claude.cmd'] : ['claude']
  const own = configured.trim().replace(/^~(?=$|[/\\])/, home)
  const directories = [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    ...(windows ? [join(process.env['APPDATA'] ?? '', 'npm')] : ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin')]),
    ...(windows ? process.env['PATH'] ?? '' : loginPath()).split(delimiter).filter(Boolean),
  ]
  const candidates = own ? [own] : [...new Set(directories)].flatMap((one) => names.map((name) => join(one, name)))
  for (const path of candidates) {
    if (!runnable(path)) continue
    const found = unwrap(path)
    if (found) return { found, searched: [] }
  }
  return { searched: own ? [own] : [...new Set(directories)].slice(0, 12) }
}

export const spawnClaude = (exe: Executable, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcessWithoutNullStreams =>
  spawn(exe.command, [...exe.prefix, ...args], { cwd, env: childEnv(env), windowsHide: true, stdio: 'pipe' })

export interface Ran { code: number; stdout: string; stderr: string }

export const runClaude = (exe: Executable, args: string[], cwd: string, options: { input?: string; timeout?: number } = {}): Promise<Ran> =>
  new Promise((resolve) => {
    const child = execFile(
      exe.command, [...exe.prefix, ...args],
      { cwd, env: childEnv(), timeout: options.timeout ?? 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr: stderr || (error && !stdout ? error.message : '') }),
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input ?? '')
  })

const MAX_SHELL_OUTPUT = 40_000

/** The `!command` of the field, run the way a terminal would run it. */
export const runShell = (command: string, cwd: string): Promise<Ran> =>
  new Promise((resolve) => {
    const [file, args] = windows ? ['cmd.exe', ['/d', '/s', '/c', command]] : [process.env['SHELL'] || '/bin/sh', ['-ilc', command]]
    const child = spawn(file as string, args as string[], { cwd, env: childEnv(), detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let late = false
    const timer = setTimeout(() => {
      late = true
      try {
        // The whole group: killing the shell alone leaves what it started holding the pipes.
        if (child.pid && !windows) process.kill(-child.pid, 'SIGKILL')
        else child.kill()
      } catch { /* already gone */ }
    }, 120_000)
    child.stdout.setEncoding('utf8').on('data', (text: string) => { if (stdout.length < MAX_SHELL_OUTPUT) stdout += text })
    child.stderr.setEncoding('utf8').on('data', (text: string) => { if (stderr.length < MAX_SHELL_OUTPUT) stderr += text })
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: error.message }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: late ? 124 : code ?? 1, stdout: stdout.slice(0, MAX_SHELL_OUTPUT), stderr: stderr.slice(0, MAX_SHELL_OUTPUT) })
    })
  })
