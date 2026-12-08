import type { Json } from '../platform'
import type { Tab } from '../tab'
import { FRAME_BODY_BYTES } from './wire'

/** What a conversation's own feed is made of. A list of what goes: the panel's private answers, its drafts and settings do not. */
export const FEED: ReadonlySet<string> = new Set([
  'agent', 'promptEcho', 'rewound', 'changesReverted', 'status', 'turnStopped', 'carryOnWait', 'error', 'accountOutranked', 'permission', 'permissionResolved',
  'planResolved', 'askResolved', 'model', 'effort', 'fastMode', 'mode', 'queue', 'terminal', 'context', 'processExited', 'processReplaced', 'replayFinished',
  'streamingText', 'sessionReset', 'conversation', 'sessionTitle', 'account',
])

/** What is true of the project: RemoteFeed.kt's list. */
export const FACTS: ReadonlySet<string> = new Set([
  'project', 'usage', 'commandHints', 'commands', 'addedCommands', 'files', 'locale', 'calmColors', 'customModels', 'mcpServers', 'mcpActionResult', 'plugins',
  'pluginActionResult', 'marketplaces', 'accounts', 'accountOutcome', 'scenarios', 'scenarioQueue', 'scenarioLive', 'scenarioRun',
])

/** Those a list of conversations needs too, not only an open one. */
export const OVERVIEW: ReadonlySet<string> = new Set(['project', 'scenarioLive', 'locale', 'calmColors', 'customModels'])

const BUDGET = 48 * 1024
const ROWS = 40

const size = (value: unknown): number => JSON.stringify(value)?.length ?? 0
const list = (value: unknown): Json[] => (Array.isArray(value) ? value : [])
const cut = (value: unknown, max: number, words = true): string => (words && typeof value === 'string' ? value.slice(0, max) : '')

const within = <T>(items: T[], spent: number): T[] => {
  let sum = spent
  const end = items.findIndex((item) => (sum += size(item) + 1) > BUDGET)
  return end < 0 ? items : items.slice(0, end)
}

const isPath = (source: string): boolean => /^([/~.\\]|[A-Za-z]:[\\/])/.test(source.replace(/^[a-z]+: /, ''))

const answers = (holder: Json): Json => !holder['inputs'] ? holder : {
  ...holder, inputs: Object.fromEntries(Object.entries(holder['inputs']).slice(0, 8).map(([name, value]) => [name, cut(value, 120)])),
}

/** A scenario without its prose, marked so: a phone that edits one fetches the whole of it first. */
const scenario = (one: Json): Json => ({
  ...one,
  ...(one['head'] ? { head: { ...one['head'], briefing: '' } } : {}),
  stages: list(one['stages']).map((stage) => ({
    ...stage, cards: list(stage['cards']).map((card) => ({ ...card, prompt: '', dod: '', after: '' })),
    ...(stage['each'] ? { each: { ...stage['each'], description: '' } } : {}),
  })),
  trimmed: true,
})

const run = (one: Json, words: boolean): Json => {
  const short = (step: Json, names: string[], max: number) => Object.fromEntries(names.filter((name) => name in step).map((name) => [name, cut(step[name], max, words)]))
  return {
    ...one,
    ...(one['snapshot'] ? { snapshot: scenario(one['snapshot']) } : {}),
    steps: list(one['steps']).map((step) => ({
      ...step, ...short(step, ['said', 'handoff'], 0), ...short(step, ['prompt', 'summary', 'verdictReason', 'error'], 240),
      ...(step['nudges'] ? { nudges: list(step['nudges']).map((text) => cut(text, 160, words)) } : {}),
      ...(step['slots'] ? { slots: Object.fromEntries(Object.entries(step['slots']).map(([name, text]) => [name, cut(text, 160, words)])) } : {}),
      ...(step['item'] ? { item: { ...step['item'], value: cut(step['item'].value, 160, words), again: cut(step['item'].again, 240, words) } } : {}),
    })),
    notes: list(one['notes']).map(({ tokens: _, ...note }) => ({ ...note, text: cut(note['text'], 400, words), ...(note['relayed'] !== undefined ? { relayed: cut(note['relayed'], 400, words) } : {}) })),
  }
}

/** A message as a phone has it: smaller, and without the paths and command lines of this machine. */
export const forPhone = (message: Json): Json => {
  switch (message['type']) {
    case 'files': return { ...message, files: within(message['files'] ?? [], 0) }
    // A server's command line is where its keys are.
    case 'mcpServers': return { ...message, servers: list(message['servers']).map((server) => ({ ...server, command: '' })) }
    case 'plugins': return { ...message, available: within(list(message['available']), size(message['installed'])) }
    case 'marketplaces': return { ...message, marketplaces: list(message['marketplaces']).map((one) => ({ ...one, source: isPath(String(one['source'] ?? '')) ? 'a local path' : one['source'] })) }
    case 'scenarios': return {
      ...message, scenarios: list(message['scenarios']).map(scenario), runs: list(message['runs']).slice(0, ROWS).map(answers),
      ...(message['schedules'] ? { schedules: list(message['schedules']).slice(0, ROWS).map(answers) } : {}),
    }
    case 'scenarioQueue': return message['queue'] ? { ...message, queue: { ...message['queue'], waiting: list(message['queue'].waiting).slice(0, ROWS).map(answers) } } : message
    case 'scenarioLive': return { ...message, runs: list(message['runs']).slice(0, ROWS).map(answers) }
    case 'scenarioRun': {
      if (!message['run']) return message
      const trimmed = { ...message, run: run(message['run'], true) }
      return size(trimmed) <= BUDGET ? trimmed : { ...message, run: run(message['run'], false) }
    }
    case 'scenarioFetched': case 'scenarioDrafted': {
      if (size(message) <= BUDGET) return message
      const { scenario: _, ...rest } = message
      return { ...rest, tooBig: true }
    }
    default: return message
  }
}

/** Which earlier message this one takes the place of. */
export const slotOf = (message: Json): string => (message['type'] === 'scenarioRun' ? `scenarioRun ${message['run']?.id ?? ''}` : message['type'])

// --- Into one frame ------------------------------------------------------------

/** [spare] keeps what was said - the text of a message, the arguments of a call - and cuts what came back from tools. */
const shorten = (value: unknown, max: number, spare: boolean): unknown => {
  if (typeof value === 'string') {
    if (value.length <= max) return value
    return `${value.slice(0, max)}\n\n… ${value.length - max} more characters are not shown on the phone: the message is too large to send whole. The full text is in the IDE.`
  }
  if (Array.isArray(value)) return value.map((one) => shorten(one, max, spare))
  if (!value || typeof value !== 'object') return value
  const object = value as Json
  if (spare && (object['type'] === 'user' || object['type'] === 'assistant') && object['message'] && !object['isMeta']) {
    const content = object['message'].content
    const kept = typeof content === 'string' ? content : list(content).map((block) => (['text', 'thinking', 'tool_use'].includes(block['type']) ? block : shorten(block, max, spare)))
    const { message, ...rest } = object
    return { ...(shorten(rest, max, spare) as Json), message: { ...message, content: kept } }
  }
  return Object.fromEntries(Object.entries(object).map(([name, one]) => [name, shorten(one, max, spare)]))
}

const withoutResults = (message: Json): Json => {
  const lighter = (event: Json): Json => { const { toolUseResult: _, tool_use_result: __, ...rest } = event; return rest }
  if (message['event']) return { ...message, event: lighter(message['event']) }
  return Array.isArray(message['entries']) ? { ...message, entries: message['entries'].map(lighter) } : message
}

export const envelope = (projectKey: string, message: Json): Buffer => Buffer.from(JSON.stringify({ p: 1, k: 'event', pj: projectKey, b: message }))

/** The message as bytes the relay will carry, shortened as far as that takes; nothing when no shortening is enough. */
export const fitted = (projectKey: string, message: Json): Buffer | undefined => {
  const tries: (() => Json)[] = [
    () => message,
    () => shorten(message, 8192, true) as Json,
    () => shorten(withoutResults(message), 1024, true) as Json,
    () => shorten(withoutResults(message), 8192, false) as Json,
    () => shorten(withoutResults(message), 1024, false) as Json,
  ]
  for (const attempt of tries) {
    const bytes = envelope(projectKey, attempt())
    if (bytes.length <= FRAME_BODY_BYTES) return bytes
  }
  // A page of something: its newest part, and the place from which to ask for the rest.
  const rows = Array.isArray(message['entries']) ? 'entries' : Array.isArray(message['events']) ? 'events' : undefined
  if (!rows) return undefined
  const all = shorten(withoutResults(message), 1024, false) as Json
  for (let from = Math.ceil(all[rows].length / 4); from < all[rows].length; from += Math.ceil(all[rows].length / 4)) {
    const kept = all[rows].slice(from)
    const bytes = envelope(projectKey, { ...all, [rows]: kept, ...(rows === 'entries' && kept[0]?.uuid ? { cursor: kept[0].uuid } : {}) })
    if (bytes.length <= FRAME_BODY_BYTES) return bytes
  }
  return undefined
}

// --- What has been said so far ---------------------------------------------------

const TAIL_ENTRIES = 300
const TAIL_CHARS = 1024 * 1024
const STRAND_ENTRIES = 30
const STRANDS_ENTRIES = 150
const STRANDS_CHARS = 512 * 1024

/** The end of a conversation, small enough for a phone. Agents' inner lines are thinned apart, so a fleet does not push out the talk. */
export const tailOf = (tab: Tab, since: number): { entries: Json[]; truncated: boolean; from: number } => {
  // A number from before a wipe counts entries of another conversation.
  const from = since > tab.wiped && since <= tab.lastSeq ? since : 0
  const { entries, truncated } = tab.tail(from)
  const kept: Json[] = []
  const strands = new Map<string, number>()
  const fleets = new Set<string>()
  let [own, ownChars, others, otherChars, lost] = [0, 0, 0, 0, truncated]
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (!FEED.has(entry['type'])) continue
    const event = entry['event'] ?? {}
    const progress = event['subtype'] === 'task_progress'
    const strand: string = event['parent_tool_use_id'] || (progress ? `task ${event['task_id']}` : '')
    if (progress && event['workflow_progress']) {
      // Each one carries the whole fleet: the newest says it all.
      if (fleets.has(strand)) continue
      fleets.add(strand)
    } else if (strand) {
      const chars = size(entry)
      const count = strands.get(strand) ?? 0
      if (count >= STRAND_ENTRIES || others >= STRANDS_ENTRIES || otherChars + chars > STRANDS_CHARS) continue
      strands.set(strand, count + 1)
      others++
      otherChars += chars
    } else {
      const chars = size(entry)
      if (own > 0 && (own >= TAIL_ENTRIES || ownChars + chars > TAIL_CHARS)) { lost = true; break }
      own++
      ownChars += chars
    }
    kept.push(entry)
  }
  return { entries: kept.reverse(), truncated: lost, from }
}

export const catchUp = (tab: Tab, since: number): Json[] => {
  const sessionId = tab.id
  const { entries, truncated, from } = tailOf(tab, since)
  const { data } = tab
  return [
    { type: 'restoreStarted', sessionId, from, ...(truncated ? { truncated: true } : {}) },
    ...(tab.context ? [{ type: 'context', sessionId, ...tab.context }] : []),
    ...(data.fastMode !== undefined ? [{ type: 'fastMode', sessionId, on: data.fastMode }] : []),
    ...entries,
    ...(tab.text || tab.thinking ? [{ type: 'streamingText', sessionId, text: tab.text, thinking: tab.thinking }] : []),
    { type: 'restoreFinished', sessionId, upTo: tab.lastSeq },
    { type: 'queue', sessionId, items: tab.queue.map(({ id, text, images, tokens, quotes }) => ({ id, text, images: images.length, tokens, ...(quotes ? { quotes } : {}) })) },
    ...(tab.terminal ? [{ type: 'terminal', sessionId, state: 'here' }] : []),
    { type: 'effort', sessionId, effort: data.effort || 'auto' },
    { type: 'model', sessionId, model: data.model, applied: true, born: true },
    { type: 'mode', sessionId, mode: data.mode, applied: true },
    { type: 'conversation', sessionId, conversationId: data.conversationId },
    { type: 'account', sessionId, accountId: '' },
  ]
}
