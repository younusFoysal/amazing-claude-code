import type { ShellMessage, WebviewMessage } from '../../webview/src/protocol'
import type { Executable } from './cli'
import type { Json, Platform } from './platform'
import type { Tab } from './tab'

/** What a feature living outside the hub sees of it. */
export interface HubAccess {
  readonly at: Platform
  executable(): Executable | undefined
  tabs(): readonly Tab[]
  activeTab(): string
  settingSources(): string
  bypassAllowed(): boolean
  /** To the panel, once. */
  send(message: ShellMessage): void
  /** To the panel, and to every page that loads later: the latest of its type is kept. */
  sendProject(message: ShellMessage): void
  /** The kept project-wide messages, by type. */
  projectMessages(): ReadonlyMap<string, Json>
  /**
   * The same road a message of the panel takes: every feature, then the hub. With [reply] the asker is a phone:
   * answers meant for whoever asked go there and not to the panel.
   */
  receive(message: WebviewMessage, reply?: (answer: Json) => void): Promise<void>
}

/** A part of the host with messages of its own. All of it optional but the name. */
export interface Feature {
  readonly name: string
  /** A message from the panel; true means it was this feature's and goes no further. */
  handle?(message: WebviewMessage): boolean | Promise<boolean>
  /** Every message from the panel, taken by anybody or by nobody: for counting, not for answering. */
  heard?(message: WebviewMessage): void
  /** A page has loaded and been handed the tabs. */
  attached?(): void
  /** Every message on its way to the panel - with `seq` and `at` on those the journal keeps. */
  sent?(message: Json): void
  /** One line of a live conversation's process, never a replayed one. */
  line?(tab: Tab, event: Json): void
  dispose?(): void
}

export type MakeFeature = (hub: HubAccess) => Feature
