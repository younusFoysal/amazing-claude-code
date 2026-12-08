import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { spawnClaude, type Executable } from './cli'
import type { Json } from './platform'

export interface SessionEvents {
  line(event: Json, raw: string): void
  request(id: string, request: Json): void
  cancelled(id: string): void
  exited(code: number, stderr: string): void
  diagnostic(text: string): void
}

interface Waiting {
  done(response: Json): void
  failed(error: Error): void
  progress?: (response: Json) => void
  timer: NodeJS.Timeout
}

/** One `claude` process and the two channels over its pipes: the conversation and the service requests. */
export class ClaudeProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly waiting = new Map<string, Waiting>()
  private readonly errors: string[] = []
  private buffered = ''
  private over = false
  private killed = false

  constructor(exe: Executable, args: string[], cwd: string, env: Record<string, string>, private readonly events: SessionEvents) {
    this.child = spawnClaude(exe, args, cwd, env)
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.read(chunk))
    this.child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      this.errors.push(...chunk.split(/\r?\n/).filter((line) => line.trim()))
      this.errors.splice(0, Math.max(0, this.errors.length - 20))
    })
    // A process that has gone away closes its pipe, and a write into it is an error event nobody else hears.
    this.child.stdin.on('error', (error) => events.diagnostic(`stdin: ${error.message}`))
    this.child.on('error', (error) => { this.errors.push(error.message); this.finish(-1) })
    this.child.on('close', (code) => this.finish(code ?? -1))
  }

  get alive(): boolean {
    return !this.over
  }

  private read(chunk: string): void {
    const lines = (this.buffered + chunk).split('\n')
    this.buffered = lines.pop() ?? ''
    for (const line of lines) this.take(line.trim())
  }

  private take(line: string): void {
    if (!line) return
    if (!line.startsWith('{')) return this.events.diagnostic(line)
    let event: Json
    try {
      event = JSON.parse(line)
    } catch {
      return this.events.diagnostic(line.slice(0, 400))
    }
    try {
      switch (event['type']) {
        case 'control_request': return this.events.request(event['request_id'], event['request'] ?? {})
        case 'control_cancel_request': return this.events.cancelled(event['request_id'])
        case 'control_response': return this.answered(event['response'] ?? {})
        case 'keep_alive': return
      }
      if (event['type'] === 'system' && event['subtype'] === 'control_request_progress') {
        this.waiting.get(event['request_id'])?.progress?.(event)
        return
      }
      this.events.line(event, line)
    } catch (error) {
      this.events.diagnostic(`a line was not handled: ${String((error as Error)?.stack ?? error)}`)
    }
  }

  private answered(response: Json): void {
    const id = response['request_id']
    const waiting = this.waiting.get(id)
    if (!waiting) return
    this.waiting.delete(id)
    clearTimeout(waiting.timer)
    if (response['subtype'] === 'success') waiting.done(response['response'] ?? {})
    else waiting.failed(new Error(String(response['error'] ?? 'refused')))
  }

  write(message: Json): boolean {
    if (this.over || !this.child.stdin.writable) return false
    this.child.stdin.write(JSON.stringify(message) + '\n')
    return true
  }

  control(request: Json, options: { timeout?: number; id?: string; progress?: (event: Json) => void } = {}): Promise<Json> {
    const id = options.id ?? randomUUID()
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error('timeout'))
      }, options.timeout ?? 20_000)
      this.waiting.set(id, { done: resolve, failed: reject, timer, ...(options.progress ? { progress: options.progress } : {}) })
      if (!this.write({ type: 'control_request', request_id: id, request })) {
        this.waiting.delete(id)
        clearTimeout(timer)
        reject(new Error('ended'))
      }
    })
  }

  cancelControl(id: string): void {
    this.write({ type: 'control_cancel_request', request_id: id })
  }

  respond(id: string, response: Json): void {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })
  }

  refuse(id: string, error: string): void {
    this.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error } })
  }

  /** Ends it without a word: the caller meant it, so nobody is told that the process has died. */
  kill(): void {
    this.killed = true
    if (this.over) return
    this.child.stdin.end()
    this.child.kill('SIGTERM')
    const force = setTimeout(() => this.child.kill('SIGKILL'), 3000)
    this.child.once('close', () => clearTimeout(force))
  }

  private finish(code: number): void {
    if (this.over) return
    // The last line may have come without a break after it.
    if (this.buffered.trim()) this.take(this.buffered.trim())
    this.over = true
    for (const waiting of this.waiting.values()) {
      clearTimeout(waiting.timer)
      waiting.failed(new Error('ended'))
    }
    this.waiting.clear()
    if (!this.killed) this.events.exited(code, this.errors.join('\n'))
  }
}
