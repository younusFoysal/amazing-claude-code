import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { HistoryEntry, TitleSource } from '../../webview/src/protocol'
import { claudeHome } from './cli'
import type { Json } from './platform'
import { cutLines, uuidOf } from './rewinds'

/** Java's String.hashCode in base 36 - how the CLI shortens a name too long for a file system. */
const hash36 = (text: string): string => {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0
  return Math.abs(hash).toString(36)
}

export const projectSlug = (path: string): string => {
  const slug = path.replace(/[^a-zA-Z0-9]/g, '-')
  return slug.length <= 200 ? slug : `${slug.slice(0, 200)}-${hash36(path)}`
}

export const projectDirs = (cwd: string): string[] => {
  const names = [projectSlug(cwd)]
  try { names.push(projectSlug(realpathSync(cwd))) } catch { /* gone */ }
  return [...new Set(names)].map((name) => join(claudeHome(), 'projects', name))
}

const validId = (id: string): boolean => /^[A-Za-z0-9_-]+$/.test(id)

export const transcriptPath = (cwd: string, id: string): string | undefined =>
  validId(id) ? projectDirs(cwd).map((dir) => join(dir, `${id}.jsonl`)).find((path) => existsSync(path)) : undefined

/** The lines of a conversation that are still part of it. */
export const readLines = (path: string): string[] => {
  let lines: string[]
  try {
    lines = readFileSync(path, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
  const cut = cutLines(lines)
  return cut.size === 0 ? lines : lines.filter((_, index) => !cut.has(index))
}

export const parseLine = (line: string): Json | undefined => {
  try { return JSON.parse(line) } catch { return undefined }
}

const HOUSEKEEPING = /^\s*<(local-command-|task-notification|bash-stdout|bash-stderr)/

export const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n') : ''

/** Words the person wrote: not a tool's answer, not the CLI talking to itself. */
export const personSaid = (event: Json): string | undefined => {
  if (event['type'] !== 'user' || event['isMeta'] || event['isSidechain'] || event['isCompactSummary']) return undefined
  const content = event['message']?.content
  if (Array.isArray(content) && content.some((block) => block?.type === 'tool_result')) return undefined
  const text = textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  return !text || HOUSEKEEPING.test(text) ? undefined : text
}

interface Summary { title: string; source: TitleSource; messages: number }
const summaries = new Map<string, { mtime: number; size: number; summary: Summary }>()

export const summarize = (path: string): Summary => {
  const stat = statSync(path)
  const kept = summaries.get(path)
  if (kept && kept.mtime === stat.mtimeMs && kept.size === stat.size) return kept.summary
  let first = '', ai = '', custom = '', messages = 0
  for (const line of readLines(path)) {
    const titled = line.includes('"custom-title"') || line.includes('"ai-title"')
    if (!titled && !line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue
    const event = parseLine(line)
    if (!event) continue
    if (event['type'] === 'custom-title') custom = event['customTitle'] ?? custom
    else if (event['type'] === 'ai-title') ai = event['aiTitle'] ?? ai
    else if (event['type'] === 'assistant') { if (!event['isSidechain'] && textOf(event['message']?.content).trim()) messages++ }
    else {
      const said = personSaid(event)
      if (said) { messages++; first ||= said }
    }
  }
  // A slash command is kept as markup; its name is what the person would recognise it by.
  const command = /<command-name>([^<]+)<\/command-name>/.exec(first)?.[1]
  const title = (custom || ai || command || first).replace(/\s+/g, ' ').trim().slice(0, 120)
  const summary: Summary = { title, source: custom ? 'user' : ai ? 'llm' : 'heuristic', messages }
  summaries.set(path, { mtime: stat.mtimeMs, size: stat.size, summary })
  return summary
}

export const listTranscripts = (cwd: string): { id: string; path: string; mtime: number }[] =>
  projectDirs(cwd)
    .flatMap((dir) => {
      try {
        return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => {
          const path = join(dir, name)
          return { id: name.slice(0, -6), path, mtime: statSync(path).mtimeMs }
        })
      } catch { return [] }
    })
    .sort((a, b) => b.mtime - a.mtime)

export const history = (cwd: string, hidden: ReadonlySet<string> = new Set()): HistoryEntry[] =>
  listTranscripts(cwd).filter(({ id }) => !hidden.has(id)).slice(0, 80).flatMap(({ id, path, mtime }) => {
    try {
      const { title, source, messages } = summarize(path)
      return messages > 0 && title ? [{ id, title, updatedAt: mtime, messages, titleSource: source }] : []
    } catch { return [] }
  }).slice(0, 40)

const MAX_OUTPUT = 8 * 1024
const PAGE_ROWS = 60
const PAGE_CHARS = 512 * 1024

const shorten = (value: unknown): unknown =>
  typeof value === 'string' && value.length > MAX_OUTPUT ? `${value.slice(0, MAX_OUTPUT)}\n…` : value

/** A line as the feed reads it, or nothing for the ones it does not draw. Only tools' output is shortened. */
export const replayable = (line: string): Json | undefined => {
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"type":"system"')) return undefined
  const event = parseLine(line)
  if (!event || event['isSidechain'] || event['isCompactSummary']) return undefined
  if (event['type'] === 'system') {
    if (event['subtype'] === 'compact_boundary') {
      const meta = event['compactMetadata'] ?? {}
      return { type: 'system', subtype: 'compact_boundary', uuid: event['uuid'], compact_metadata: { trigger: meta.trigger, pre_tokens: meta.preTokens, post_tokens: meta.postTokens, duration_ms: meta.durationMs } }
    }
    const stdout = event['subtype'] === 'local_command' ? /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(event['content'] ?? '')?.[1] : undefined
    return stdout?.trim() ? { type: 'assistant', uuid: event['uuid'], message: { content: [{ type: 'text', text: stdout }] } } : undefined
  }
  if (event['type'] !== 'user' && event['type'] !== 'assistant') return undefined
  const message = event['message']
  if (!message) return undefined
  const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
  if (!Array.isArray(content)) return undefined
  const trimmed = content.map((block: Json) => {
    if (block?.['type'] !== 'tool_result') return block
    const inner = block['content']
    return { ...block, content: Array.isArray(inner) ? inner.map((one: Json) => (one?.['type'] === 'text' ? { ...one, text: shorten(one['text']) } : one)) : shorten(inner) }
  })
  return { ...event, message: { ...message, content: trimmed } }
}

export interface Page { entries: Json[]; cursor?: string }

/** The last stretch of a conversation, or the one above [before]. */
export const page = (lines: string[], before?: string): Page => {
  let end = lines.length
  if (before) {
    end = lines.findIndex((line) => uuidOf(line) === before || line.includes(`"uuid":"${before}"`))
    if (end < 0) return { entries: [] }
  }
  const entries: Json[] = []
  let chars = 0
  let index = end - 1
  for (; index >= 0; index--) {
    const line = lines[index]!
    if (entries.length >= PAGE_ROWS || (entries.length > 0 && chars + line.length > PAGE_CHARS)) break
    const event = replayable(line)
    if (!event) continue
    entries.unshift(event)
    chars += line.length
  }
  const more = lines.slice(0, index + 1).some((line) => replayable(line))
  const cursor = more ? entries.find((event) => event['uuid'])?.['uuid'] : undefined
  return { entries, ...(cursor ? { cursor } : {}) }
}

export const lastModel = (lines: string[]): string => {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!line.includes('"type":"assistant"')) continue
    const event = parseLine(line)
    const model = event?.['message']?.model
    if (model && model !== '<synthetic>' && !event?.['isSidechain']) return model
  }
  return ''
}

/** What one agent of a workflow did, read off a transcript of its own. */
export const agentTranscript = (cwd: string, conversation: string, agentId: string): Json => {
  if (!validId(conversation) || !validId(agentId)) return { found: false }
  for (const dir of projectDirs(cwd)) {
    const base = join(dir, conversation, 'subagents')
    const places = [base]
    try { places.push(...readdirSync(join(base, 'workflows')).map((name) => join(base, 'workflows', name))) } catch { /* none */ }
    const path = places.map((place) => join(place, `agent-${agentId}.jsonl`)).find((one) => existsSync(one))
    if (!path) continue
    let prompt = '', output = ''
    const steps: string[] = []
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const event = parseLine(line)
      if (!event) continue
      const content = event['message']?.content
      if (event['type'] === 'user' && !prompt) prompt = textOf(content)
      if (event['type'] !== 'assistant' || !Array.isArray(content)) continue
      for (const block of content) {
        if (block.type === 'text' && block.text?.trim()) output = block.text
        if (block.type === 'tool_use') {
          const input = block.input ?? {}
          steps.push(`${block.name} ${String(input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? '').split('\n')[0]}`.trim().slice(0, 200))
        }
      }
    }
    return { found: true, prompt: prompt.slice(0, 20_000), steps: steps.slice(-200), output: output.slice(0, 40_000), truncated: steps.length > 200 || output.length > 40_000 }
  }
  return { found: false }
}
