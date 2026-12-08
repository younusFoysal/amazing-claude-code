import type { WebviewMessage } from '../../../webview/src/protocol'
import type { Json } from '../platform'

/**
 * What a phone may ask for: RemoteCommands.kt, where each is argued, less two things this host keeps for the desk:
 * adding or removing an MCP server (a command run on this machine) and starting a conversation that asks nothing.
 * A channel that can send a message to the agent can run commands on this machine, so this is a list of what
 * is allowed and never of what is not: a message type nobody has thought about is refused.
 */
export const ALLOWED: ReadonlySet<string> = new Set([
  'ready', 'prompt', 'queuePrompt', 'unqueuePrompt', 'reorderQueue', 'cancelCarryOn', 'permissionDecision', 'planDecision', 'askAnswer', 'askDismiss',
  'stop', 'kill', 'stopTask', 'sideQuestion', 'sideQuestionCancel', 'rewindPreview', 'rewind', 'history', 'historyPage', 'resumeSession',
  'search', 'searchAi', 'searchCancel', 'newSession', 'renameSession', 'voiceToken', 'setModel', 'setEffort', 'setFastMode',
  'mcpList', 'mcpReconnect', 'mcpAuthenticate', 'pluginList', 'marketplaceList',
  'scenarios', 'scenarioFetch', 'scenarioOpen', 'scenarioAnswer', 'scenarioTell', 'scenarioPause', 'scenarioResume', 'scenarioContinue', 'scenarioStop',
  'scenarioSave', 'scenarioDelete', 'scenarioDuplicate', 'scenarioPlace', 'scenarioDraft', 'scenarioDraftCancel', 'scenarioRun', 'scenarioSchedule',
  'scenarioUnschedule', 'scenarioRunDelete', 'scenarioRunStar', 'scenarioLog', 'scenarioQueue', 'scenarioQueueRemove', 'scenarioQueueMove',
  'scenarioQueueMode', 'scenarioQueueGoOn', 'scenarioQueueClear', 'accountList', 'accountUse', 'accountRename', 'accountForget', 'accountLogout',
])

/** Fields the hub takes for text without looking. A phone's JSON is somebody else's, so here it is looked at. */
const TEXT = ['sessionId', 'id', 'uuid', 'text', 'title', 'titleSource', 'kind', 'parentId', 'before', 'model', 'effort', 'mode', 'decision', 'message', 'conversationId', 'taskId', 'name', 'command', 'transport', 'question', 'query', 'scope', 'lastSeen', 'runId']
const MODES = new Set(['manual', 'acceptEdits', 'plan', 'auto', 'dontAsk'])
const ID = /^[A-Za-z0-9_-]{1,100}$/
/** Goes into the CLI's command line, or into a control request: one word, nothing a shell or a flag is made of. */
const WORD = /^[A-Za-z0-9][\w.:[\]/@-]{0,120}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const words = (message: Json, names: string[]): Json => Object.fromEntries(names.filter((name) => message[name] !== undefined && message[name] !== '').map((name) => [name, message[name]]))

const prompt = (message: Json): Json => ({
  ...words(message, ['type', 'sessionId', 'id', 'uuid', 'tokens', 'quotes', 'steering', 'before']),
  // No `editor`: what the desk's editor shows is not for whoever is on the other end of the relay.
  text: message['text'] ?? '',
  ...(message['type'] === 'queuePrompt' ? { id: message['id'] ?? '', tokens: Array.isArray(message['tokens']) ? message['tokens'] : [{ kind: 'text', value: message['text'] ?? '' }] } : {}),
  images: (Array.isArray(message['images']) ? message['images'] : [])
    .filter((image: Json) => typeof image?.['mediaType'] === 'string' && typeof image['data'] === 'string')
    .map(({ mediaType, data }: Json) => ({ mediaType, data })),
})

const newSession = (message: Json): Json | undefined => {
  if (!message['sessionId']) return undefined
  const branch = message['kind'] === 'branch' || message['kind'] === 'fork'
  const mode = message['mode'] === 'default' ? 'manual' : message['mode']
  return {
    ...words(message, ['type', 'sessionId', 'title', 'model', 'effort']),
    // How a conversation of its own begins is the phone's to choose, except with no permission checks; `setMode` is not allowed.
    ...(MODES.has(mode) ? { mode } : {}),
    kind: branch ? 'branch' : 'main',
    ...(branch ? { parentId: message['parentId'] || 'main' } : {}),
    ...(branch && UUID.test(message['before'] ?? '') ? { before: message['before'], ...(message['code'] === true ? { code: true } : {}) } : {}),
  }
}

/** A scenario's steps carry modes of their own, and one written from a phone may not be the way around `newSession`. */
const checked = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(checked)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, key === 'permissionMode' && !MODES.has(String(one).trim()) ? (one === '' ? '' : 'default') : checked(one)]))
}

/** A phone's message as the hub may have it, or nothing for one it may not have at all. */
export const admit = (message: Json): WebviewMessage | undefined => {
  const type = message['type']
  if (typeof type !== 'string' || !ALLOWED.has(type)) return undefined
  // A scenario's fields are its own desk's to read; `message` and the like mean other things there.
  if (!type.startsWith('scenario') && TEXT.some((name) => message[name] !== undefined && typeof message[name] !== 'string')) return undefined
  if (message['sessionId'] !== undefined && message['sessionId'] !== '' && !ID.test(message['sessionId'])) return undefined
  for (const name of ['model', 'effort']) if (message[name] && !WORD.test(message[name])) return undefined

  const said = (over: Json = {}): WebviewMessage => ({ ...message, ...over }) as unknown as WebviewMessage
  switch (type) {
    case 'prompt': case 'queuePrompt': return message['sessionId'] ? (prompt(message) as unknown as WebviewMessage) : undefined
    case 'newSession': return newSession(message) as WebviewMessage | undefined
    // "Always" writes a rule into this machine's settings for good, so from a distance it is a "once".
    case 'permissionDecision': return said({ decision: ['once', 'always'].includes(message['decision']) ? 'once' : 'deny' })
    case 'planDecision': return said({ decision: message['decision'] === 'approve' ? 'approve' : 'keepPlanning' })
    case 'askAnswer': return said({ answers: message['answers'] && typeof message['answers'] === 'object' ? message['answers'] : {}, text: message['text'] ?? '' })
    case 'reorderQueue': return Array.isArray(message['ids']) ? said() : undefined
    case 'sideQuestion': return said({ history: Array.isArray(message['history']) ? message['history'] : [] })
    case 'rewind': case 'rewindPreview': return UUID.test(message['uuid'] ?? '') ? said({ conversation: message['conversation'] === true, files: message['files'] === true }) : undefined
    case 'resumeSession': return message['sessionId'] ? said() : undefined
    case 'renameSession': return said({ title: (message['title'] ?? '').replace(/\s+/g, ' ').slice(0, 100) })
    case 'setFastMode': return said({ on: message['on'] === true })
    case 'scenarioSave': return said({ scenario: checked(message['scenario']) })
    default: return said()
  }
}

const PER_MINUTE: Record<string, number> = {
  prompt: 10, queuePrompt: 10, newSession: 15, resumeSession: 15, permissionDecision: 40, planDecision: 40, askAnswer: 40, askDismiss: 40,
  stop: 20, kill: 10, stopTask: 20, sideQuestion: 10, ready: 60, revoked: 6, search: 120, searchAi: 10,
  mcpList: 20, mcpReconnect: 10, mcpAuthenticate: 5, pluginList: 10, marketplaceList: 10,
  accountList: 20, recentHistory: 20, accountUse: 5, accountForget: 5, accountLogout: 5,
  scenarios: 20, scenarioFetch: 30, scenarioOpen: 20, scenarioAnswer: 20, scenarioTell: 20, scenarioPause: 10, scenarioResume: 10, scenarioStop: 10,
  scenarioSave: 15, scenarioDelete: 10, scenarioDuplicate: 10, scenarioPlace: 30, scenarioDraft: 10, scenarioRun: 10, scenarioSchedule: 15,
  scenarioUnschedule: 15, scenarioRunDelete: 15, scenarioRunStar: 30, scenarioQueue: 10, scenarioQueueRemove: 20, scenarioQueueMove: 30,
  scenarioQueueMode: 20, scenarioQueueGoOn: 10, scenarioQueueClear: 10,
}
export { PER_MINUTE }

const DEFAULT_PER_MINUTE = 30
const WINDOW_MS = 60_000
const MAX_MESSAGE_BYTES = 256 * 1024
const MAX_BYTES_PER_MINUTE = 8 * 1024 * 1024

/** How often and how much: a phone in somebody else's hands may do what yours may, just not a thousand times a minute. */
export class RemoteLimits {
  private readonly windows = new Map<string, number[]>()
  private readonly volume = new Map<string, [number, number][]>()

  allow(deviceId: string, kind: string, now = Date.now()): boolean {
    const key = `${deviceId}:${kind}`
    const recent = (this.windows.get(key) ?? []).filter((at) => now - at <= WINDOW_MS)
    const allowed = recent.length < (PER_MINUTE[kind] ?? DEFAULT_PER_MINUTE)
    if (allowed) recent.push(now)
    this.windows.set(key, recent)
    return allowed
  }

  allowBytes(deviceId: string, bytes: number, now = Date.now()): boolean {
    if (bytes > MAX_MESSAGE_BYTES) return false
    const recent = (this.volume.get(deviceId) ?? []).filter(([at]) => now - at <= WINDOW_MS)
    this.volume.set(deviceId, recent)
    if (recent.reduce((sum, [, size]) => sum + size, 0) + bytes > MAX_BYTES_PER_MINUTE) return false
    recent.push([now, bytes])
    return true
  }

  forget(deviceId: string): void {
    for (const key of this.windows.keys()) if (key.startsWith(`${deviceId}:`)) this.windows.delete(key)
    this.volume.delete(deviceId)
  }
}

const KEPT = 64

/** A message is said once however many times it arrives: a phone sends it again until it hears that it has. */
export class ArrivedMessages {
  private readonly bySession = new Map<string, Set<string>>()

  first(sessionId: string, id: string): boolean {
    let ids = this.bySession.get(sessionId)
    if (!ids) this.bySession.set(sessionId, (ids = new Set()))
    if (ids.has(id)) return false
    ids.add(id)
    if (ids.size > KEPT) ids.delete(ids.values().next().value!)
    return true
  }

  keep(sessions: ReadonlySet<string>): void {
    for (const id of this.bySession.keys()) if (!sessions.has(id)) this.bySession.delete(id)
  }
}
