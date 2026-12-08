import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { childEnv, claudeHome, readJson } from './cli'

const EXCLUDED = new Set(['.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'target', '.gradle', '.idea', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.cache', '.turbo', 'coverage', '.DS_Store'])
const MAX_FILES = 4000
const MAX_DEPTH = 14

/** The project's files for the `@` list; nearest first, so a huge tree loses its depths rather than its top. */
export const projectFiles = (root: string): string[] => {
  const found: string[] = []
  let level = ['']
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0 && found.length < MAX_FILES; depth++) {
    const next: string[] = []
    for (const dir of level) {
      let entries
      try { entries = readdirSync(join(root, dir), { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (EXCLUDED.has(entry.name)) continue
        if (found.length >= MAX_FILES) return found
        const path = dir ? `${dir}/${entry.name}` : entry.name
        if (entry.isDirectory()) { found.push(`${path}/`); next.push(path) }
        else if (entry.isFile()) found.push(path)
      }
    }
    level = next
  }
  return found
}

export type Hints = Record<string, { description: string; argumentHint: string }>

const frontmatter = (path: string): { description: string; argumentHint: string } => {
  let text = ''
  try { text = readFileSync(path, 'utf8').slice(0, 8192) } catch { /* unreadable: a name without a hint */ }
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  const field = (name: string): string => {
    const lines = block.split(/\r?\n/)
    const at = lines.findIndex((line) => line.startsWith(`${name}:`))
    if (at < 0) return ''
    let value = lines[at]!.slice(name.length + 1).trim()
    if (/^[|>][-+]?$/.test(value)) {
      const folded: string[] = []
      for (const line of lines.slice(at + 1)) { if (!/^\s+\S/.test(line)) break; folded.push(line.trim()) }
      value = folded.join(' ')
    }
    return value.replace(/^(["'])(.*)\1$/, '$2')
  }
  return { description: field('description').slice(0, 400), argumentHint: field('argument-hint') }
}

const addCommands = (hints: Hints, dir: string, prefix: string, depth = 0): void => {
  if (depth > 4) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) addCommands(hints, path, `${prefix}${entry.name}:`, depth + 1)
    else if (entry.name.endsWith('.md')) hints[prefix + basename(entry.name, '.md')] = frontmatter(path)
  }
}

const addSkills = (hints: Hints, dir: string, prefix: string): void => {
  let names: string[]
  try { names = readdirSync(dir) } catch { return }
  for (const name of names) {
    const path = join(dir, name, 'SKILL.md')
    if (existsSync(path)) hints[prefix + name] = frontmatter(path)
  }
}

export const commandHints = (root: string): Hints => {
  const hints: Hints = {}
  const installed = readJson(join(claudeHome(), 'plugins', 'installed_plugins.json'))['plugins'] ?? {}
  for (const [id, places] of Object.entries(installed)) {
    const place = Array.isArray(places) ? places[0]?.installPath : undefined
    if (typeof place !== 'string') continue
    const prefix = `${id.split('@')[0]}:`
    addCommands(hints, join(place, 'commands'), prefix)
    addSkills(hints, join(place, 'skills'), prefix)
  }
  for (const base of [claudeHome(), join(root, '.claude')]) {
    addSkills(hints, join(base, 'skills'), '')
    addCommands(hints, join(base, 'commands'), '')
  }
  return hints
}

const run = (file: string, args: string[], cwd: string): Promise<string> =>
  new Promise((resolve) => execFile(file, args, { cwd, timeout: 10_000, env: childEnv(), windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout.trim())))

export const branchOf = (root: string): Promise<string> => run('git', ['branch', '--show-current'], root)

export const pullRequestOf = async (root: string): Promise<{ number: string; url: string } | undefined> => {
  try {
    const { number, url, state } = JSON.parse(await run('gh', ['pr', 'view', '--json', 'number,url,state'], root))
    return state === 'OPEN' ? { number: String(number), url } : undefined
  } catch { return undefined }
}

const IMAGES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' }
export const imageType = (path: string): string | undefined => IMAGES[path.split('.').pop()?.toLowerCase() ?? '']

export const imageData = (path: string): string => {
  const type = imageType(path)
  try {
    if (!type || statSync(path).size > 20 * 1024 * 1024) return ''
    return `data:${type};base64,${readFileSync(path).toString('base64')}`
  } catch { return '' }
}
