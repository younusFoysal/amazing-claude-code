import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { ClaudeConfigSetting } from '../../webview/src/protocol'
import { claudeHome, globalConfig, readJson, runClaude } from './cli'
import type { Feature, HubAccess } from './feature'
import type { Json } from './platform'

/**
 * Claude Code's own settings: the list comes from `/config` of the CLI and so does every write. Only the values
 * are read by us, off its files, since in this mode it does not say them - the plugin's ClaudeConfig.kt.
 */
type Layer = 'policy' | 'local' | 'project' | 'user'
const STRENGTH: Layer[] = ['policy', 'local', 'project', 'user']

export interface Entry { key: string; options: string[]; free: boolean }

export const parse = (text: string): Entry[] => {
  const found = new Map<string, Entry>()
  for (const line of text.split('\n')) {
    const [, key, raw] = /^([A-Za-z][A-Za-z0-9_]*)=(.+)$/.exec(line.trim()) ?? []
    if (!key || !raw || found.has(key)) continue
    const values = raw.trim()
    const free = values.startsWith('<') && values.endsWith('>')
    found.set(key, { key, free, options: free ? [] : values.split('|').map((one) => one.trim()).filter(Boolean) })
  }
  return [...found.values()]
}

interface Spec {
  global: boolean
  path: string[]
  fallback?: string
  group: 'work' | 'terminal'
  local?: boolean
  read?: (value: unknown) => string | undefined
  offWhen?: string
}

const scalar = (value: unknown): string | undefined => (['string', 'number', 'boolean'].includes(typeof value) ? String(value) : undefined)
const spec = (global: boolean, path: string, fallback: string | undefined, group: Spec['group'], rest: Partial<Spec> = {}): Spec => ({ global, path: path.split('.'), group, ...(fallback === undefined ? {} : { fallback }), ...rest })

/** In the order of importance, which is the order of the screen. No fallback means the CLI works it out as it goes. */
const SPECS: Record<string, Spec> = {
  autoCompact: spec(true, 'autoCompactEnabled', 'true', 'work'),
  checkpoints: spec(true, 'fileCheckpointingEnabled', 'true', 'work'),
  thinking: spec(false, 'alwaysThinkingEnabled', 'true', 'work'),
  language: spec(false, 'language', 'default', 'work'),
  outputStyle: spec(false, 'outputStyle', 'default', 'work', { local: true }),
  promptSuggestionEnabled: spec(false, 'promptSuggestionEnabled', 'true', 'work'),
  workflows: spec(false, 'enableWorkflows', undefined, 'work', { offWhen: 'disableWorkflows' }),
  workflowKeywordTriggerEnabled: spec(false, 'workflowKeywordTriggerEnabled', 'true', 'work'),
  workflowSizeGuideline: spec(false, 'workflowSizeGuideline', undefined, 'work'),
  useAutoModeDuringPlan: spec(false, 'useAutoModeDuringPlan', 'true', 'work'),
  worktreeBaseRef: spec(false, 'worktree.baseRef', 'fresh', 'work'),
  switchModelsOnFlag: spec(false, 'switchModelsOnFlag', undefined, 'work', { read: (value) => (value === true ? 'Switch automatically' : value === false ? 'Ask each time' : undefined) }),
  chrome: spec(true, 'claudeInChromeDefaultEnabled', 'false', 'work'),
  remoteControl: spec(true, 'remoteControlAtStartup', 'default', 'work'),
  inputNeededNotifEnabled: spec(true, 'inputNeededNotifEnabled', 'false', 'work'),
  agentPushNotifEnabled: spec(true, 'agentPushNotifEnabled', 'false', 'work'),
  model: spec(false, 'model', 'default', 'terminal'),
  permissionMode: spec(false, 'permissions.defaultMode', 'default', 'terminal'),
  theme: spec(true, 'theme', 'dark', 'terminal'),
  editor: spec(true, 'editorMode', 'normal', 'terminal', { read: (value) => (value === 'emacs' ? 'normal' : scalar(value)) }),
  verbose: spec(true, 'verbose', 'false', 'terminal'),
  tips: spec(false, 'spinnerTipsEnabled', 'true', 'terminal', { local: true }),
  reduceMotion: spec(false, 'prefersReducedMotion', 'false', 'terminal', { local: true }),
  recap: spec(false, 'awaySummaryEnabled', undefined, 'terminal'),
  timeFormat: spec(false, 'timeFormat', 'auto', 'terminal'),
  turnDuration: spec(true, 'showTurnDuration', 'true', 'terminal'),
  progressBar: spec(true, 'terminalProgressBarEnabled', 'true', 'terminal'),
  notifChannel: spec(true, 'preferredNotifChannel', 'auto', 'terminal'),
  autoScroll: spec(true, 'autoScrollEnabled', 'true', 'terminal'),
  copyFullResponse: spec(true, 'copyFullResponse', 'false', 'terminal'),
  copyOnSelect: spec(true, 'copyOnSelect', 'true', 'terminal'),
  gitignore: spec(true, 'respectGitignore', 'true', 'terminal'),
  defaultToAgentsView: spec(true, 'defaultToAgentsView', 'false', 'terminal'),
  leftArrowOpensAgents: spec(true, 'leftArrowOpensAgents', 'true', 'terminal'),
  externalEditorContext: spec(true, 'externalEditorContext', 'false', 'terminal'),
  prStatus: spec(true, 'prStatusFooterEnabled', 'true', 'terminal'),
  autoInstallIdeExtension: spec(true, 'autoInstallIdeExtension', 'true', 'terminal'),
}
const ORDER = Object.keys(SPECS)

export interface Files { layers: [Layer, Json][]; global: Json }

const managed = (): string =>
  process.platform === 'darwin' ? '/Library/Application Support/ClaudeCode/managed-settings.json'
    : process.platform === 'win32' ? 'C:\\Program Files\\ClaudeCode\\managed-settings.json' : '/etc/claude-code/managed-settings.json'

const filesOf = (cwd: string, sources: string): Files => {
  const read = sources ? sources.split(',') : ['user', 'project', 'local']
  const paths: Record<Layer, string> = {
    policy: managed(), local: join(cwd, '.claude', 'settings.local.json'), project: join(cwd, '.claude', 'settings.json'), user: join(claudeHome(), 'settings.json'),
  }
  return { global: globalConfig(), layers: STRENGTH.filter((layer) => layer === 'policy' || read.includes(layer)).map((layer) => [layer, readJson(paths[layer])]) }
}

const at = (root: Json, path: string[]): unknown => path.reduce<unknown>((value, name) => (value && typeof value === 'object' ? (value as Json)[name] : undefined), root)

const valueOf = (one: Spec, files: Files): { value?: string; layer?: Layer } => {
  const layers = one.global ? files.layers.filter(([layer]) => layer === 'policy' || layer === 'user') : files.layers
  if (one.offWhen) {
    const off = layers.find(([, settings]) => settings[one.offWhen!] === true)
    if (off) return { value: 'false', layer: off[0] }
  }
  const read = one.read ?? scalar
  const said = (stored: unknown, layer?: Layer) => {
    const value = read(stored)
    return { ...(value === undefined ? {} : { value }), ...(layer ? { layer } : {}) }
  }
  for (const [layer, settings] of layers) {
    const stored = at(settings, one.path)
    if (stored !== undefined && stored !== null) return said(stored, layer)
  }
  const old = one.global ? at(files.global, one.path) : undefined
  if (old !== undefined && old !== null) return said(old)
  return one.fallback === undefined ? {} : { value: one.fallback }
}

export const settingsOf = (entries: Entry[], files: Files): ClaudeConfigSetting[] => {
  const place = (key: string) => { const found = ORDER.indexOf(key); return found < 0 ? ORDER.length : found }
  return [...entries].sort((a, b) => place(a.key) - place(b.key)).map((entry) => {
    const base = { key: entry.key, options: entry.options, ...(entry.free ? { free: true } : {}) }
    const one = SPECS[entry.key]
    if (!one) return { ...base, group: 'other' as const }
    const { value, layer } = valueOf(one, files)
    // Held by a stronger file than the one a change is written to: a switch here would move nothing.
    const locked = layer && STRENGTH.indexOf(layer) < STRENGTH.indexOf(one.local ? 'local' : 'user')
    return { ...base, group: one.group, ...(value === undefined ? {} : { value }), ...(locked ? { lockedBy: layer } : {}), ...(one.local ? { projectOnly: true } : {}) }
  })
}

/** Only a key off the list and a value off its list: what comes out of here runs in a process on this machine. */
export const command = (entries: Entry[], key: string, value: string): string | undefined => {
  const entry = entries.find((one) => one.key === key)
  const line = value.replace(/[\r\n]+/g, ' ').trim()
  return entry && line && (entry.free || entry.options.includes(line)) ? `/config ${key}=${line}` : undefined
}

export const claudeConfig = (hub: HubAccess): Feature => {
  let catalog: { of: string; entries: Entry[] } | undefined
  let changing = false
  const files = () => filesOf(hub.at.cwd, hub.settingSources())
  const run = async (input: string) => {
    const exe = hub.executable()
    return exe ? runClaude(exe, ['-p', '--no-session-persistence'], hub.at.cwd, { input, timeout: 60_000 }) : { code: 127, stdout: '', stderr: 'not found' }
  }
  const say = (rest: { loading?: boolean; error?: string; outcome?: { key: string; ok: boolean; message?: string } } = {}) =>
    hub.sendProject({ type: 'claudeConfig', settings: catalog && !rest.error && !rest.loading ? settingsOf(catalog.entries, files()) : [], ...rest })

  const list = async () => {
    const exe = hub.executable()
    if (!exe) return say({ error: 'noCli' })
    let stamp = exe.path
    try { stamp += statSync(exe.path).mtimeMs } catch { /* named by its path alone */ }
    if (catalog?.of === stamp) return say()
    say({ loading: true })
    const entries = parse((await run('/config')).stdout)
    if (entries.length === 0) return say({ error: 'unreadable' })
    catalog = { of: stamp, entries }
    say()
  }

  const change = async (key: string, value: string) => {
    const entries = catalog?.entries ?? []
    const line = command(entries, key, value)
    // Two at once would each write the file from its own reading of it.
    if (!line || changing) return say({ outcome: { key, ok: false } })
    changing = true
    const current = () => settingsOf(entries.filter((one) => one.key === key), files())[0]?.value
    const before = current()
    try {
      const { code, stdout, stderr } = await run(line)
      const after = current()
      // Judged by the file rather than by what the CLI says of it.
      const ok = code === 0 && (after === undefined || after.toLowerCase() === value.trim().toLowerCase() || (Boolean(entries.find((one) => one.key === key)?.free) && after !== before))
      say({ outcome: { key, ok, message: (stdout || stderr).trim().slice(0, 400) } })
    } finally { changing = false }
  }

  return {
    name: 'claudeConfig',
    async handle(message) {
      if (message.type === 'askClaudeConfig') await list()
      else if (message.type === 'setClaudeConfig') await change(message.key, message.value)
      else return false
      return true
    },
  }
}
