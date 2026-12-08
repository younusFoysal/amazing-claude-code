import type { Executable } from '../cli'
import { launchArgs } from '../launch'
import type { Json } from '../platform'
import { ClaudeProcess } from '../session'
import type { Picture } from '../tab'

export interface ToolRequest { requestId: string; toolName: string; input: Json }

export interface RunnerOptions {
  exe: Executable
  cwd: string
  model: string
  effort: string
  mode: string
  briefing: string
  settingSources: string
  bypassAllowed: boolean
  resume?: string
  /** Tools the CLI takes away altogether: a rule in somebody's settings could allow a call without asking us. */
  without?: string[]
}

export interface RunnerEvents {
  line(event: Json): void
  error(message: string): void
  permission(request: ToolRequest): void
  withdrawn(requestId: string): void
  crashed(): void
  /** [stale] is the end of a turn that had been interrupted. */
  turnEnded(stale: boolean): void
  /** A turn nobody asked for: helpers in the background have reported. */
  turnStarted(): void
  diagnostic(text: string): void
}

/** An interrupted turn closes with a result of its own; after this long it is not waited for. */
const CLOSING_MS = 8000

/** One conversation of a run: a process raised by its first prompt, and the knowledge of whether a turn is open. */
export class Runner {
  conversationId = ''
  busy = false
  private process: ClaudeProcess | undefined
  private readonly asked = new Map<string, ToolRequest>()
  private closing: NodeJS.Timeout | undefined
  private held: [string, Picture[]][] = []
  private over = false

  constructor(private readonly options: RunnerOptions, private readonly events: RunnerEvents) {}

  sendPrompt(text: string, images: Picture[] = []): boolean {
    if (this.over) return false
    // Sent into a turn that is being interrupted, a prompt goes down with it, or is answered by its end.
    if (this.closing) {
      this.held.push([text, images])
      return true
    }
    const process = this.raise()
    const content = [
      ...(text ? [{ type: 'text', text }] : []),
      ...images.map(({ mediaType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data: data.replace(/^data:[^,]*,/, '') } })),
    ]
    this.busy = true
    return process.write({ type: 'user', message: { role: 'user', content } })
  }

  interrupt(): void {
    this.held = []
    if (!this.busy || this.closing || !this.process) return
    this.closing = setTimeout(() => this.settled(), CLOSING_MS)
    void this.process.control({ subtype: 'interrupt' }).catch(() => {})
  }

  answerPermission(requestId: string, allow: boolean, message: string, extra: Json = {}): void {
    const request = this.asked.get(requestId)
    if (!request) return
    this.asked.delete(requestId)
    this.process?.respond(requestId, allow
      ? { behavior: 'allow', updatedInput: { ...request.input, ...extra } }
      : { behavior: 'deny', message: message || 'The user declined.' })
  }

  stop(): void {
    this.over = true
    this.busy = false
    clearTimeout(this.closing)
    this.closing = undefined
    this.held = []
    this.process?.kill()
  }

  private raise(): ClaudeProcess {
    if (this.process?.alive) return this.process
    const { exe, cwd, without, ...launch } = this.options
    const args = launchArgs({ ...launch, ...(this.conversationId ? { resume: this.conversationId } : {}) })
    if (without?.length) args.push('--disallowedTools', without.join(','))
    const on = <T extends unknown[]>(work: (...args: T) => void) => (...args: T): void => { if (!this.over) work(...args) }
    const process = new ClaudeProcess(exe, args, cwd, { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }, {
      line: on((event) => this.read(event)),
      request: on((id, request) => {
        if (request['subtype'] !== 'can_use_tool') return this.process?.refuse(id, 'not here')
        const asked: ToolRequest = { requestId: id, toolName: String(request['tool_name'] ?? ''), input: request['input'] ?? {} }
        this.asked.set(id, asked)
        this.events.permission(asked)
      }),
      cancelled: on((id) => {
        if (this.asked.delete(id)) this.events.withdrawn(id)
      }),
      exited: on((_code, stderr) => {
        this.busy = false
        if (stderr) this.events.error(stderr)
        this.events.crashed()
      }),
      diagnostic: (text) => this.events.diagnostic(text),
    })
    this.process = process
    if (launch.effort === 'ultracode') void process.control({ subtype: 'apply_flag_settings', settings: { effortLevel: 'xhigh', ultracode: true } }).catch(() => {})
    return process
  }

  private read(event: Json): void {
    const own = !event['parent_tool_use_id']
    if (own && typeof event['session_id'] === 'string' && event['session_id']) this.conversationId = event['session_id']
    const starts = (event['type'] === 'system' && event['subtype'] === 'init' && !event['task_id'])
      || (own && (event['type'] === 'assistant' || event['type'] === 'stream_event'))
    if (starts && !this.busy) {
      this.busy = true
      this.events.turnStarted()
    }
    this.events.line(event)
    if (event['type'] !== 'result' || this.over) return
    this.busy = false
    if (this.closing) return this.settled()
    this.events.turnEnded(false)
  }

  private settled(): void {
    clearTimeout(this.closing)
    this.closing = undefined
    if (this.over) return
    const held = this.held
    this.held = []
    if (held.length === 0) return this.events.turnEnded(true)
    for (const [text, images] of held) this.sendPrompt(text, images)
  }
}
