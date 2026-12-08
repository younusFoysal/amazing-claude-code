import type { EditorRef } from '../../webview/src/protocol'

/**
 * What the hub needs from the editor around it. Apart from VS Code itself on purpose: everything but the
 * windows and dialogs runs - and is tested - against a plain Node process.
 */
export interface Platform {
  readonly cwd: string
  readonly projectName: string
  readonly version: string
  readonly soundsDir: string
  /** The editor's own sounds, where it has them: what its chat is heard by while it works is ours too. */
  readonly editorSoundsDir?: string
  readonly language: string
  /** A folder of the extension's own, shared by every window. May not exist yet. */
  readonly storageDir: string
  /** The system's keychain, for what must not lie in a file. */
  readonly secrets: { get(key: string): Promise<string | undefined>; set(key: string, value: string | undefined): Promise<void> }
  /** Said outside the panel, with at most one button; true when it was pressed. */
  warn(text: string, button?: string): Promise<boolean>
  /** News that waits for no answer. */
  notify?(text: string): void
  post(message: unknown): void
  getState<T>(scope: 'workspace' | 'global', key: string): T | undefined
  setState(scope: 'workspace' | 'global', key: string, value: unknown): void
  claudePath(): string
  setClaudePath(path: string): void
  log(text: string): void
  logText(): string
  isDark(): boolean
  typography(): { mono: string; size: number }
  /** The panel is on screen and its window has the focus. */
  isWatched(): boolean
  saveAll(): Promise<void>
  /** The open file or the selection, and what the agent is told about it. */
  editorContext(): { ref: EditorRef; reminder: string } | undefined
  openFile(path: string, at: { line?: number; column?: number; endLine?: number; endColumn?: number; find?: string }): Promise<void>
  findByName(name: string): Promise<string[]>
  pickFiles(): Promise<string[]>
  saveImage(name: string, data: Buffer): Promise<void>
  trash(path: string): Promise<void>
  openExternal(url: string): void
  openKeybindings(): void
  openDevTools(): void
  clipboardRead(): Promise<string>
  clipboardWrite(text: string): void
  terminal(options: { name: string; command: string; args: string[]; cwd?: string; env?: Record<string, string>; onClose?: () => void }): {
    show(): void
    dispose(): void
  }
}

export type Json = Record<string, any>
