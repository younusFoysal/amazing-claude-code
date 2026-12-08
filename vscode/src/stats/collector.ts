import type { WebviewMessage } from '../../../webview/src/protocol'
import type { Json } from '../platform'
import { add, count, dateOf, dayIn, hashOf, list, markMinute, raise, type Day } from './book'
import type { Ledger } from './ledger'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const QUICK_TURN_MS = 30_000
const LONG_TURN_MS = 10 * MINUTE_MS
const HISTORIAN_AGE_MS = 30 * 24 * HOUR_MS
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** What an edit adds and takes away, with the matching head and tail cut off - the feed's own badge. */
export const editLines = (oldText: string, newText: string): { added: number; removed: number } => {
  const before = oldText.split('\n'), after = newText.split('\n')
  let head = 0, tail = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail++
  return { added: after.length - head - tail, removed: before.length - head - tail }
}
export const writtenLines = (content: string): number => {
  const trimmed = content.replace(/\n+$/, '')
  return trimmed ? trimmed.split('\n').length : 0
}
export const isTestPath = (path: string): boolean => {
  const parts = path.replaceAll('\\', '/').toLowerCase().split('/')
  const name = parts.pop() ?? ''
  return /(^|[._-])(test|tests|spec|specs)([._-]|$)|_test\.|\.test\.|\.spec\.|test_/.test(name)
    || parts.some((part) => ['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'testing'].includes(part))
}
export const slashCommandOf = (said: string): string => /^\s*\/(\S+)/.exec(said)?.[1]?.toLowerCase() ?? ''
export const familyOf = (model: string): string =>
  ['Opus', 'Sonnet', 'Haiku', 'Fable', 'Mythos'].find((family) => model.toLowerCase().includes(family.toLowerCase())) ?? model
/** The CLI signs its own words `<synthetic>`, and some proxies sign `custom`: neither worked the turn. */
const isModel = (signature: string): boolean => signature !== '' && !signature.startsWith('<') && signature.toLowerCase() !== 'custom'

interface Call { path: string; added: number; removed: number; single: boolean }

class Conversation {
  readonly pending = new Map<string, Call>()
  files = new Set<string>()
  touchedTest = false
  model = ''
  id = ''
  cost = 0
  todoDone = false
  readonly minutes = new Set<number>()
}

/** What the statistics need to know of the conversations, asked for at the moment it is needed. */
export interface Surroundings {
  tab(id: string): { parentGroup: string; depth: number } | undefined
  running(): string[]
  /** When the transcript of a conversation was last touched. */
  touched(conversation: string): number | undefined
}

/** Watches the conversations of this window and writes the figures of a day (StatsCollector.kt). */
export class Collector {
  private readonly conversations = new Map<string, Conversation>()
  /** The day a tab was last counted as a conversation: at its first sign of life, never at its opening. */
  private readonly counted = new Map<string, string>()
  /** Which journal messages were counted: the journal is sent again, whole, to every page that loads. */
  private readonly seen = new Set<string>()
  private readonly permissions = new Map<string, string>()
  private readonly forks = new Map<string, number>()
  private turnEnds: number[] = []

  constructor(private readonly key: string, private readonly name: string, private readonly ledger: Ledger, private readonly around: Surroundings, private readonly clock: () => number = Date.now) {}

  private day(change: (day: Day) => void, marked = false): void {
    const now = this.clock()
    this.ledger.update((book) => {
      const day = dayIn(book, this.key, this.name, now)
      change(day)
      const date = new Date(now)
      if (marked) markMinute(day, date.getHours() * 60 + date.getMinutes())
    })
  }

  private conversation(id: string): Conversation {
    let one = this.conversations.get(id)
    if (!one) this.conversations.set(id, one = new Conversation())
    return one
  }

  /** This minute counts for a conversation. [born] false: a hand on the keyboard starts none by itself. */
  private alive(id: string, born = true): void {
    if (!id || (!born && !this.conversations.has(id))) return
    const { minutes } = this.conversation(id)
    minutes.add(Math.floor(this.clock() / MINUTE_MS))
    const { size } = minutes
    const fresh = this.countSession(id)
    this.day((day) => { if (fresh) add(day, 'sessions'); raise(day, 'longestSession', size) })
  }

  private countSession(id: string): boolean {
    const date = dateOf(this.clock())
    if (this.counted.get(id) === date) return false
    this.counted.set(id, date)
    return true
  }

  // --- The agent's stream ------------------------------------------------------

  line(tab: string, event: Json): void {
    switch (event['type']) {
      case 'assistant': {
        const message = event['message']
        if (isModel(text(message?.model))) this.conversation(tab).model = message.model
        for (const block of Array.isArray(message?.content) ? message.content : []) if (block?.type === 'tool_use') this.toolUse(this.conversation(tab), block)
        return
      }
      case 'user':
        for (const block of Array.isArray(event['message']?.content) ? event['message'].content : []) if (block?.type === 'tool_result') this.toolResult(this.conversation(tab), block)
        return
      case 'result': return this.result(tab, event)
      case 'system': {
        const one = this.conversation(tab)
        const id = text(event['session_id'])
        // A fresh conversation starts its running cost from nothing.
        if (event['subtype'] === 'init' && id && id !== one.id) { one.id = id; one.cost = 0 }
        return
      }
      case 'rate_limit_event': return this.rateLimit(event['rate_limit_info'] ?? {})
    }
  }

  private toolUse(one: Conversation, block: Json): void {
    const name = text(block['name'])
    if (!name) return
    const input: Json = block['input'] ?? {}
    this.day((day) => count(day, 'tools', name.startsWith('mcp__') ? 'MCP' : name))
    if (name === 'TodoWrite') {
      const todos = input['todos']
      const done = Array.isArray(todos) && todos.length > 0 && todos.every((todo) => todo?.status === 'completed')
      // The same finished list written again is not a second one.
      if (done && !one.todoDone) this.day((day) => add(day, 'todosDone'))
      one.todoDone = done
      return
    }
    if (!block['id'] || !EDIT_TOOLS.has(name)) return
    const path = text(input['file_path']) || text(input['notebook_path'])
    if (name === 'Write') { one.pending.set(block['id'], { path, added: writtenLines(text(input['content'])), removed: 0, single: false }); return }
    const edits: Json[] = name === 'MultiEdit' ? (Array.isArray(input['edits']) ? input['edits'] : []) : [input]
    const changes = edits.map((edit) => editLines(text(edit?.['old_string']), text(edit?.['new_string'])))
    const added = changes.reduce((sum, change) => sum + change.added, 0)
    const removed = changes.reduce((sum, change) => sum + change.removed, 0)
    one.pending.set(block['id'], { path, added, removed, single: name !== 'MultiEdit' && added === 1 && removed === 1 })
  }

  /** Only an edit that landed counts: not a refused one, not a failed one. */
  private toolResult(one: Conversation, block: Json): void {
    const call = one.pending.get(block['tool_use_id'])
    one.pending.delete(block['tool_use_id'])
    if (!call || block['is_error'] === true) return
    const file = call.path ? hashOf(call.path) : ''
    if (file) one.files.add(file)
    if (isTestPath(call.path)) one.touchedTest = true
    this.day((day) => {
      add(day, 'edits')
      add(day, 'linesAdded', call.added)
      add(day, 'linesRemoved', call.removed)
      raise(day, 'biggestEdit', call.added)
      if (call.single) add(day, 'singleLineEdits')
      if (file) list(day, 'files', file)
    }, true)
  }

  private result(tab: string, event: Json): void {
    const one = this.conversation(tab)
    const took = Number(event['duration_ms']) || 0
    const usage: Json = event['usage'] ?? {}
    const total = event['total_cost_usd']
    // The CLI reports the conversation's running total; a smaller one is a conversation begun again.
    const cost = typeof total !== 'number' ? 0 : total < one.cost ? total : total - one.cost
    if (typeof total === 'number') one.cost = total
    const { size: files } = one.files
    const { touchedTest, model } = one
    one.files = new Set()
    one.touchedTest = false
    one.pending.clear()
    const now = this.clock()
    this.turnEnds = [...this.turnEnds.filter((at) => now - at <= HOUR_MS), now]
    const inHour = this.turnEnds.length
    this.day((day) => {
      add(day, 'turns')
      add(day, 'turnMillis', took)
      raise(day, 'longestTurnMillis', took)
      if (took >= 1 && took < QUICK_TURN_MS) add(day, 'quickTurns')
      if (took >= LONG_TURN_MS) add(day, 'longTurns')
      raise(day, 'maxTurnsInHour', inHour)
      raise(day, 'maxFilesInTurn', files)
      if (touchedTest) add(day, 'testTurns')
      add(day, 'tokensIn', Number(usage['input_tokens']) || 0)
      add(day, 'tokensOut', Number(usage['output_tokens']) || 0)
      add(day, 'tokensCacheRead', Number(usage['cache_read_input_tokens']) || 0)
      add(day, 'tokensCacheWrite', Number(usage['cache_creation_input_tokens']) || 0)
      if (cost > 0) add(day, 'cost', cost)
      if (model) count(day, 'models', familyOf(model))
    }, true)
    this.alive(tab)
  }

  /** A window that really stopped the work; the CLI repeats itself, so each is known by its reset time. */
  private rateLimit(info: Json): void {
    const resets = Number(info['resetsAt']) * 1000
    const stopped = String(info['status']).toLowerCase() === 'rejected' && !info['isUsingOverage'] && !info['overageInUse'] && !info['rateLimitGraceActive'] && !(resets <= this.clock())
    const kind = text(info['rateLimitType'])
    if (!stopped || kind.startsWith('seven_day')) return
    this.day((day) => list(day, 'ranOutWindows', `:${kind}:${info['resetsAt'] ?? ''}`))
  }

  // --- What the panel says -----------------------------------------------------

  heard(message: WebviewMessage): void {
    switch (message.type) {
      case 'stat':
        if (message.kind === 'activity') { this.day(() => {}, true); this.alive(message.sessionId ?? '', false) }
        else if (message.kind === 'prompt') this.day((day) => { add(day, 'attachments', Math.max(0, message.attachments | 0)); add(day, 'quotes', Math.max(0, message.quotes | 0)) })
        else if (message.kind === 'thanks' && message.way) this.day((day) => list(day, 'thanksWays', message.way))
        // 'feature' feeds the plugin's usage reports, which this extension does not send.
        return
      case 'newSession': {
        const parent = message.kind === 'branch' && message.parentId && !this.around.tab(message.sessionId) ? this.around.tab(message.parentId) : undefined
        const inTree = parent ? (this.forks.get(parent.parentGroup) ?? 0) + 1 : 0
        if (parent) this.forks.set(parent.parentGroup, inTree)
        return this.day((day) => {
          if (!parent) return
          add(day, 'forks')
          raise(day, 'maxForksInTree', inTree)
          raise(day, 'maxDepth', parent.depth + 1)
        }, true)
      }
      case 'closeSession': this.conversations.delete(message.sessionId); return
      case 'resumeSession': {
        // Asked now: the conversation is about to be opened and its file touched.
        const touched = this.around.touched(message.conversationId)
        const old = touched !== undefined && this.clock() - touched >= HISTORIAN_AGE_MS
        this.conversations.delete(message.sessionId)
        const fresh = this.countSession(message.sessionId)
        return this.day((day) => { if (fresh) add(day, 'sessions'); if (old) add(day, 'historian') }, true)
      }
    }
  }

  private first(message: Json, id: unknown): boolean {
    const mark = `${message['type']}:${message['sessionId']}:${id}`
    if (this.seen.has(mark)) return false
    this.seen.add(mark)
    return true
  }

  // --- What the panel is told --------------------------------------------------

  sent(message: Json): void {
    switch (message['type']) {
      // The message as it really left: from the field, out of the queue, off a phone.
      case 'promptEcho': {
        if (message['auto'] || !this.first(message, message['uuid'] ?? message['id'])) return
        const tokens: Json[] = Array.isArray(message['tokens']) ? message['tokens'] : []
        const images = tokens.filter((token) => token?.['chip']?.kind === 'img' && token['chip'].data).length
        const slash = slashCommandOf(text(tokens[0]?.['value']))
        const hour = new Date(this.clock()).getHours()
        this.day((day) => {
          add(day, 'prompts')
          if (hour >= 5 && hour <= 7) add(day, 'earlyPrompts')
          if (hour <= 4) add(day, 'latePrompts')
          add(day, 'attachments', images)
          if (slash) list(day, 'slash', slash)
        }, true)
        return this.alive(text(message['sessionId']))
      }
      case 'permission': this.permissions.set(message['id'], text(message['toolName'])); return
      case 'permissionResolved': {
        if (message['decision'] === 'withdrawn' || !this.first(message, message['id'])) return
        const denied = message['decision'] === 'deny'
        const edit = EDIT_TOOLS.has(this.permissions.get(message['id']) ?? '')
        return this.day((day) => {
          add(day, 'permissionsAsked')
          add(day, denied ? 'permissionsDenied' : 'permissionsAllowed')
          if (denied && edit) add(day, 'editsRefused')
        }, true)
      }
      case 'planResolved':
        if (message['decision'] === 'withdrawn' || !this.first(message, message['id'])) return
        return this.day((day) => { if (message['decision'] === 'approve') add(day, 'plansApproved') }, true)
      case 'mcpServers': return this.atLeast('mcpConnected', message['servers'], (server) => server['status'] === 'connected')
      case 'plugins': return this.atLeast('plugins', message['installed'], (plugin) => plugin['enabled'] !== false)
      case 'remoteState': {
        const paired = Array.isArray(message['devices']) ? message['devices'].length : 0
        if (paired > this.ledger.read().devicesPaired) this.ledger.update((book) => { book.devicesPaired = Math.max(book.devicesPaired, paired) })
      }
    }
  }

  private atLeast(mark: 'mcpConnected' | 'plugins', rows: unknown, counts: (row: Json) => boolean): void {
    const total = Array.isArray(rows) ? rows.filter(counts).length : 0
    if (total > 0) this.day((day) => raise(day, mark, total))
  }

  /** Every half-minute: a minute with a turn running is a minute at work. */
  tick(): void {
    const running = this.around.running()
    if (!running.length) return
    this.day(() => {}, true)
    for (const id of running) this.alive(id)
  }
}
