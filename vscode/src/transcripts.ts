import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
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

/** Past this a conversation is read without what nobody reads again: the pictures its tools returned, and the CLI's own papers. */
const HUGE = 128 * 1024 * 1024
const CHUNK = 4 * 1024 * 1024

/** A line at a time: a file of half a gigabyte is longer than a string may be. */
export const eachLine = (path: string, take: (line: string) => void): void => {
  const file = openSync(path, 'r')
  try {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, fstatSync(file).size + 1))
    let begun: Buffer[] = []
    for (let read = 0; (read = readSync(file, chunk, 0, chunk.length, null)) > 0;) {
      let from = 0
      for (let end = 0; (end = chunk.indexOf(10, from)) >= 0 && end < read; from = end + 1) {
        const line = (begun.length > 0 ? Buffer.concat([...begun, chunk.subarray(from, end)]) : chunk.subarray(from, end)).toString('utf8').trim()
        begun = []
        if (line) take(line)
      }
      // Copied: the chunk is read into again.
      if (from < read) begun.push(Buffer.from(chunk.subarray(from, read)))
    }
    const last = Buffer.concat(begun).toString('utf8').trim()
    if (last) take(last)
  } finally { closeSync(file) }
}

const slim = (line: string): string | undefined => {
  if (!line.startsWith('{"parentUuid":') && !/"type":"(user|assistant|system|custom-title|ai-title|last-prompt)"/.test(line.slice(0, 2000))) return undefined
  return line.length > 64 * 1024 && line.includes('"tool_result"') ? line.replace(/[A-Za-z0-9+/=]{8192,}/g, '') : line
}

/** The beginning and the end of a file: what a conversation was named by lies in one or the other. */
const ends = (path: string, size: number): string[] => {
  const file = openSync(path, 'r')
  try {
    const part = (from: number): string => { const buffer = Buffer.alloc(CHUNK); return buffer.subarray(0, readSync(file, buffer, 0, CHUNK, from)).toString('utf8') }
    return [...part(0).split('\n').slice(0, -1), ...part(Math.max(0, size - CHUNK)).split('\n').slice(1)].filter(Boolean)
  } finally { closeSync(file) }
}

/** The lines of a conversation that are still part of it. */
export const readLines = (path: string): string[] => {
  const lines: string[] = []
  try {
    const huge = statSync(path).size > HUGE
    eachLine(path, (line) => { const kept = huge ? slim(line) : line; if (kept) lines.push(kept) })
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

/** `messages` is nought when they were not counted. */
interface Summary { title: string; source: TitleSource; messages: number; counted: boolean }
const summaries = new Map<string, { mtime: number; size: number; summary: Summary }>()

export const summarize = (path: string, whole = HUGE): Summary => {
  const stat = statSync(path)
  const kept = summaries.get(path)
  const counted = stat.size <= whole
  if (kept && kept.mtime === stat.mtimeMs && kept.size === stat.size && (kept.summary.counted || !counted)) return kept.summary
  let first = '', ai = '', custom = '', messages = 0
  for (const line of counted ? readLines(path) : ends(path, stat.size)) {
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
  const summary: Summary = { title, source: custom ? 'user' : ai ? 'llm' : 'heuristic', messages: counted ? messages : 0, counted }
  summaries.set(path, { mtime: stat.mtimeMs, size: stat.size, summary })
  return summary
}

const transcriptsIn = (dir: string): { id: string; path: string; mtime: number }[] => {
  try {
    return readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => {
      const path = join(dir, name)
      return { id: name.slice(0, -6), path, mtime: statSync(path).mtimeMs }
    })
  } catch { return [] }
}

export const listTranscripts = (cwd: string): { id: string; path: string; mtime: number }[] =>
  projectDirs(cwd).flatMap(transcriptsIn).sort((a, b) => b.mtime - a.mtime)

export const history = (cwd: string, hidden: ReadonlySet<string> = new Set()): HistoryEntry[] =>
  listTranscripts(cwd).filter(({ id }) => !hidden.has(id)).slice(0, 80).flatMap(({ id, path, mtime }) => {
    try {
      const { title, source, messages, counted } = summarize(path)
      return (messages > 0 || !counted) && title ? [{ id, title, updatedAt: mtime, messages, titleSource: source }] : []
    } catch { return [] }
  }).slice(0, 40)

/** The folder a conversation is held in. The CLI finds one only from there, and the name of its place does not read back. */
const folderOf = (path: string, place: string): string | undefined => {
  for (const line of ends(path, statSync(path).size)) {
    for (const [, raw] of line.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)) {
      try { const cwd = JSON.parse(raw!) as string; if (projectSlug(cwd) === place) return cwd } catch { /* cut short */ }
    }
  }
  return undefined
}

const places = (): string[] => { try { return readdirSync(join(claudeHome(), 'projects')) } catch { return [] } }

/** A conversation of any folder, by its name alone. */
export const findAnywhere = (id: string): { path: string; folder: string } | undefined => {
  if (!validId(id)) return undefined
  for (const place of places()) {
    const path = join(claudeHome(), 'projects', place, `${id}.jsonl`)
    const folder = existsSync(path) ? folderOf(path, place) : undefined
    if (folder) return { path, folder }
  }
  return undefined
}

const LIST_WHOLE = 8 * 1024 * 1024

/** Every other folder's conversations, the latest first. */
export const elsewhere = async (cwd: string, hidden: (folder: string) => ReadonlySet<string>): Promise<HistoryEntry[]> => {
  const here = new Set(projectDirs(cwd).map((dir) => basename(dir)))
  const passing = ['/tmp', '/private/tmp', tmpdir(), join('/private', tmpdir())]
  const found: HistoryEntry[] = []
  for (const place of places()) {
    if (here.has(place)) continue
    let folder: string | undefined
    let skip: ReadonlySet<string> | undefined
    for (const { id, path, mtime } of transcriptsIn(join(claudeHome(), 'projects', place))) {
      await new Promise((resolve) => setImmediate(resolve))
      try {
        folder ??= folderOf(path, place)
        if (!folder) continue
        if (passing.some((one) => folder!.startsWith(one + sep))) break
        const { title, source, messages, counted } = summarize(path, LIST_WHOLE)
        if (!title || (counted && messages === 0) || (skip ??= hidden(folder)).has(id)) continue
        found.push({ id, title, updatedAt: mtime, messages, titleSource: source, folder, ...(existsSync(folder) ? {} : { gone: true }) })
      } catch { /* being written, or gone */ }
    }
  }
  return found.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 500)
}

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
    return { ...block, content: Array.isArray(inner) ? inner.filter((one: Json) => !(one?.['type'] === 'image' && one['source']?.data === '')).map((one: Json) => (one?.['type'] === 'text' ? { ...one, text: shorten(one['text']) } : one)) : shorten(inner) }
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
