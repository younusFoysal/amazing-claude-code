import type { Json } from '../platform'

/* What a run reads off the lines of its processes. Ports of LiveWords, TurnEndings, BackgroundWork and ClaudeRateLimit. */

export const BREAK = '\n\n'
const own = (event: Json): boolean => !event['parent_tool_use_id']

/** The newest words of a card: a blank line for a new block of text, or the next piece of one. */
export const livePiece = (event: Json): string | undefined => {
  if (event['type'] !== 'stream_event' || !own(event)) return undefined
  const inner = event['event'] ?? {}
  if (inner.type === 'content_block_start') return inner.content_block?.type === 'text' ? BREAK : undefined
  if (inner.type === 'content_block_delta' && inner.delta?.type === 'text_delta') return inner.delta.text || undefined
  return undefined
}

export const addWords = (said: string, piece: string, limit: number): string => {
  if (piece === BREAK) return said.trim() ? said.trimEnd() + BREAK : said
  return newest(said + piece, limit)
}

/** The end of the text rather than its start, cut at a paragraph, a line or at least a word. */
export const newest = (text: string, limit: number): string => {
  if (text.length <= limit) return text
  const from = text.length - limit
  const window = text.slice(from)
  const at = (mark: string): number | undefined => {
    const found = window.indexOf(mark)
    return found >= 0 && found < limit / 2 ? found : undefined
  }
  const paragraph = at(BREAK), line = at('\n'), word = at(' ')
  const cut = paragraph !== undefined ? from + paragraph + 2 : line !== undefined ? from + line + 1 : word !== undefined ? from + word + 1 : from
  const kept = text.slice(cut).replace(/^\n+/, '')
  const fence = openFence(text.slice(0, cut))
  if (fence) return `${fence}\n${kept}`
  return paragraph === undefined && line === undefined ? `...${kept}` : kept
}

/** The opening line of a code block the text ends inside of. */
const openFence = (text: string): string | undefined => {
  let open: string | undefined
  let length = 0
  for (const line of text.split('\n')) {
    const match = /^[ \t]*(`{3,})([^`]*)$/.exec(line)
    if (!match) continue
    if (open === undefined) {
      open = line.trim()
      length = match[1]!.length
    } else if (match[1]!.length === length && !match[2]!.trim()) open = undefined
  }
  return open
}

/**
 * Everything a turn meant to end with. The CLI's `result` is only its last message, and a hook of the project may
 * send the agent back to work after the report: what comes last then is a note about the hook.
 */
export class TurnEndings {
  private message = ''
  private words: string[] = []
  private going: string[] = []
  last: string[] = []

  read(event: Json): void {
    if (event['type'] === 'result') return this.finish(event)
    if (!own(event)) return
    if (event['type'] === 'assistant') {
      const body = event['message'] ?? {}
      if (body.id !== this.message) {
        this.message = body.id ?? ''
        this.words = []
      }
      for (const block of Array.isArray(body.content) ? body.content : []) {
        if (block?.type === 'text' && block.text?.trim()) this.words.push(block.text.trim())
      }
    } else if (event['type'] === 'stream_event' && event['event']?.type === 'message_delta' && event['event'].delta?.stop_reason === 'end_turn') {
      if (this.words.length) this.going.push(this.words.join('\n\n'))
      this.message = ''
      this.words = []
    }
  }

  clear(): void {
    this.message = ''
    this.words = []
    this.going = []
    this.last = []
  }

  private finish(event: Json): void {
    const said = typeof event['result'] === 'string' ? event['result'].trim() : ''
    this.last = said && !this.going.at(-1)?.includes(said) ? [...this.going, said] : this.going
    this.message = ''
    this.words = []
    this.going = []
  }
}

/** The kinds of background task that end by reporting; an older CLI sent subagents without a type. */
const REPORTING = ['', 'local_agent', 'local_workflow', 'mcp_task']
export const HELPERS_COMMAND_MS = 30 * 60_000

/**
 * The helpers a card started in the background and has not heard from: what tells "this turn ended" from "the
 * work ended". A command of the card's own is not waited for - it may be a dev server; a helper's is, for a while.
 */
export class BackgroundWork {
  private going = new Set<string>()
  private commands = new Set<string>()
  private readonly helpersCommands = new Map<string, number>()
  /** The CLI has sent a whole set: from then on it is the truth, and the pairs are not. */
  private levels = false

  busy(now = Date.now()): boolean {
    return this.going.size > 0 || this.anyCommand((since) => now - since < HELPERS_COMMAND_MS)
  }

  overdue(now = Date.now()): boolean {
    return this.anyCommand((since) => now - since >= HELPERS_COMMAND_MS)
  }

  private anyCommand(test: (since: number) => boolean): boolean {
    return [...this.commands].some((id) => {
      const since = this.helpersCommands.get(id)
      return since !== undefined && test(since)
    })
  }

  read(event: Json, now = Date.now()): void {
    if (event['type'] !== 'system') return
    const id = typeof event['task_id'] === 'string' ? event['task_id'] : ''
    switch (event['subtype']) {
      case 'background_tasks_changed': {
        if (!Array.isArray(event['tasks'])) return
        const tasks: Json[] = event['tasks'].filter((task) => task && typeof task === 'object')
        this.levels = true
        this.going = new Set(tasks.filter(reports).map((task) => task['task_id']))
        this.commands = new Set(tasks.filter(isCommand).map((task) => task['task_id']))
        return
      }
      case 'task_started':
        // The only line that says whose a command is. It may come before the command joins the set, or minutes
        // after, so the mark goes only with the command's own end.
        if (isCommand(event) && event['owned_by_subagent'] === true) this.helpersCommands.set(id, now)
        if (this.levels) return
        if (reports(event)) this.going.add(id)
        if (isCommand(event)) this.commands.add(id)
        return
      case 'task_notification':
        this.helpersCommands.delete(id)
        if (this.levels) return
        this.going.delete(id)
        this.commands.delete(id)
    }
  }
}

const live = (task: Json): boolean => Boolean(task['task_id']) && task['ambient'] !== true && task['skip_transcript'] !== true
const kind = (task: Json): string => (typeof task['task_type'] === 'string' ? task['task_type'] : '')
const reports = (task: Json): boolean => live(task) && REPORTING.includes(kind(task))
const isCommand = (task: Json): boolean => live(task) && kind(task) === 'local_bash'

/** The turn was refused by a usage limit: the CLI's own word for it, and not a helper's refusal. */
export const isLimitRefusal = (event: Json): boolean => event['type'] === 'assistant' && event['error'] === 'rate_limit' && own(event)

/** A limit that really stops work: refused, not running on extra usage, and not over already. */
export const limitStop = (event: Json, now = Date.now()): { window: string; resetsAt?: number } | undefined => {
  const info = event['type'] === 'rate_limit_event' ? event['rate_limit_info'] : undefined
  if (!info || String(info.status ?? '').toLowerCase() !== 'rejected') return undefined
  if (info.isUsingOverage === true || info.overageInUse === true || info.rateLimitGraceActive === true) return undefined
  const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined
  if (resetsAt !== undefined && resetsAt <= now) return undefined
  return { window: String(info.rateLimitType ?? ''), ...(resetsAt !== undefined ? { resetsAt } : {}) }
}

const TOKENS = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']

/** What a finished turn says it cost: the conversation's running total in dollars, and this turn's tokens. */
export const spentBy = (event: Json): { total?: number; tokens: number } => ({
  ...(typeof event['total_cost_usd'] === 'number' ? { total: event['total_cost_usd'] } : {}),
  tokens: TOKENS.reduce((sum, name) => sum + (typeof event['usage']?.[name] === 'number' ? event['usage'][name] : 0), 0),
})
