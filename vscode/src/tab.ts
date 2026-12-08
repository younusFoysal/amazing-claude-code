import type { AgentStatus, ClosedTab, QueuedMessage, TitleSource } from '../../webview/src/protocol'
import type { Json } from './platform'
import type { ClaudeProcess } from './session'

export interface Picture { mediaType: string; data: string }
export interface Prompt extends Pick<QueuedMessage, 'tokens' | 'quotes'> {
  id: string
  uuid?: string
  text: string
  images: Picture[]
  editor?: boolean
  steering?: boolean
  before?: string
}

export interface Pending { kind: 'permission' | 'plan' | 'ask'; requestId: string; cardId: string; input: Json; tool: string; suggestions: Json[] }

/** What of a tab outlives the window. */
export interface SavedTab {
  id: string
  title: string
  titleSource: TitleSource
  parentId?: string
  groupId: string
  depth: number
  conversationId: string
  /** The folder it works in, when that is not the window's: a conversation brought from another project. */
  cwd?: string
  model: string
  effort: string
  mode: string
  fastMode?: boolean
  context?: { used: number; max: number }
  /** A fork not spoken in yet: whose conversation it comes out of, and the last message it keeps. */
  fork?: { parent: string; at?: string; source: string; title: string; cut: boolean }
  /** It continues the main thread of a scenario run; `untold` until a message has said the role is over. */
  afterHead?: 'untold' | 'told'
  pins?: unknown
  draft?: { tokens?: unknown; quotes?: unknown }
}
export type SavedClosedTab = ClosedTab & { tab?: SavedTab }

const RANK: Record<TitleSource, number> = { default: 0, heuristic: 1, llm: 2, user: 3 }
const MAX_ENTRIES = 2000
const MAX_CHARS = 8 * 1024 * 1024

export class Tab {
  status: AgentStatus = 'idle'
  process: ClaudeProcess | undefined
  crashed = false
  queue: Prompt[] = []
  pending = new Map<string, Pending>()
  text = ''
  thinking = ''
  context: { used: number; max: number } | undefined
  terminal: { show(): void; dispose(): void } | undefined
  titleAsked = false
  /** Counts /clear and the like: an answer about a conversation the tab no longer holds is thrown away. */
  epoch = 0
  private journal: { seq: number; at: number; message: Json; size: number }[] = []
  private nextSeq = 1
  private chars = 0
  private gone = 0
  /** The last number of a conversation this tab no longer holds. */
  wiped = 0

  constructor(public data: SavedTab) { this.context = data.context }

  get id(): string { return this.data.id }
  get lastSeq(): number { return this.nextSeq - 1 }

  rename(title: string, source: TitleSource): boolean {
    if (!title || RANK[source] < RANK[this.data.titleSource]) return false
    this.data.title = title
    this.data.titleSource = source
    return true
  }

  record(message: Json): Json {
    const entry = { seq: this.nextSeq++, at: Date.now(), message, size: JSON.stringify(message).length }
    this.journal.push(entry)
    this.chars += entry.size
    while (this.journal.length > MAX_ENTRIES || (this.chars > MAX_CHARS && this.journal.length > 1)) {
      const dropped = this.journal.shift()!
      this.chars -= dropped.size
      this.gone = dropped.seq
    }
    return { ...message, seq: entry.seq, at: entry.at }
  }

  tail(since: number): { entries: Json[]; truncated: boolean } {
    return {
      entries: this.journal.filter((entry) => entry.seq > since).map((entry) => ({ ...entry.message, seq: entry.seq, at: entry.at })),
      truncated: this.journal.length > 0 && since < this.gone,
    }
  }

  wipe(): void {
    this.journal = []
    this.chars = 0
    // A wiped past is not a lost one: nobody is to be told that the beginning was not kept.
    this.gone = 0
    this.wiped = this.lastSeq
    this.text = ''
    this.thinking = ''
  }

  /** Drops everything from the message [uuid] on, and says from which entry. */
  cutFrom(uuid: string): number {
    const at = Math.max(0, this.journal.findIndex((entry) => JSON.stringify(entry.message).includes(`"${uuid}"`)))
    const from = this.journal[at]?.seq ?? this.nextSeq
    this.journal = this.journal.slice(0, at)
    this.chars = this.journal.reduce((sum, entry) => sum + entry.size, 0)
    return from
  }
}
