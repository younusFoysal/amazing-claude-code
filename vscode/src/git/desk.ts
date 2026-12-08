import * as vscode from 'vscode'
import { eachOf, findRepos, GitError, look, repoOf, stashesOf, type Repo, type Stash } from './git'

/** The colour a repository is told apart by, the same wherever it is named. */
export const colorOf = (name: string): string => {
  let hash = 0x811c9dc5
  for (const letter of name) hash = Math.imul(hash ^ letter.charCodeAt(0), 0x01000193) >>> 0
  hash = (hash ^ (hash >>> 15)) >>> 0
  const [hue, s, l] = [hash % 360, 0.42, 0.5]
  const part = (n: number) => {
    const k = (n + hue / 30) % 12
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0')
  }
  return `#${part(0)}${part(8)}${part(4)}`
}

/** The repositories of the window as they stand, kept fresh. */
export class Desk implements vscode.Disposable {
  repos: Repo[] = []
  stashes: Stash[] = []
  ready = false
  private readonly changed = new vscode.EventEmitter<void>()
  readonly onChange = this.changed.event
  private readonly log = vscode.window.createOutputChannel("Foysal's Assistant: Git")
  private readonly dirty = new Set<string>()
  private timer: NodeJS.Timeout | undefined
  private finding: Promise<void> | undefined
  private readonly own: vscode.Disposable[] = [this.log, this.changed]

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*')
    const touched = (uri: vscode.Uri) => this.touched(uri.fsPath)
    this.own.push(
      watcher, watcher.onDidChange(touched), watcher.onDidCreate(touched), watcher.onDidDelete(touched),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.find()),
      vscode.window.onDidChangeWindowState(({ focused }) => { if (focused) this.soon(this.repos.map(({ root }) => root)) }),
    )
  }

  get folders(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter(({ uri }) => uri.scheme === 'file').map(({ uri }) => uri.fsPath)
  }

  repo(root: string): Repo | undefined { return this.repos.find((one) => one.root === root) }

  /** The repository of the file being edited, or of the folder itself. */
  get current(): Repo | undefined {
    const editor = vscode.window.activeTextEditor?.document.uri
    const roots = this.repos.map(({ root }) => root)
    const root = (editor?.scheme === 'file' ? repoOf(roots, editor.fsPath) : undefined) ?? this.folders.map((one) => repoOf(roots, one)).find(Boolean)
    return (root ? this.repo(root) : undefined) ?? this.repos[0]
  }

  private touched(path: string): void {
    if (path.includes('/node_modules/')) return
    const inside = path.lastIndexOf('/.git/')
    // Of git's own files, those that move when something of the repository does.
    if (inside >= 0 && !/^(HEAD|index|MERGE_HEAD|FETCH_HEAD|packed-refs|refs\/.*|rebase-.*)$/.test(path.slice(inside + 6))) return
    if (inside < 0 && path.endsWith('/.git')) { void this.find(); return }
    const root = inside >= 0 ? this.repo(path.slice(0, inside))?.root : repoOf(this.repos.map((one) => one.root), path)
    if (root) this.soon([root])
  }

  private soon(roots: string[]): void {
    for (const root of roots) this.dirty.add(root)
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      const now = [...this.dirty]
      this.dirty.clear()
      void this.refresh(now)
    }, 700)
  }

  find(): Promise<void> {
    return (this.finding ??= (async () => {
      try {
        const roots = await findRepos(this.folders)
        this.repos = await eachOf(roots, look)
        this.stashes = (await eachOf(roots, stashesOf)).flat()
      } finally {
        this.finding = undefined
        this.ready = true
        this.changed.fire()
      }
    })())
  }

  async refresh(roots: string[]): Promise<void> {
    const fresh = new Map((await eachOf(roots, async (root) => [root, await look(root), await stashesOf(root)] as const)).map((one) => [one[0], one]))
    this.repos = this.repos.map((one) => fresh.get(one.root)?.[1] ?? one)
    this.stashes = this.repos.flatMap(({ root }) => fresh.get(root)?.[2] ?? this.stashes.filter((one) => one.root === root))
    this.changed.fire()
  }

  /** Done with a word at the foot of the window while it runs; what went wrong is said, and false returned. */
  async run(title: string, root: string, work: () => Promise<unknown>): Promise<boolean> {
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, work)
      return true
    } catch (error) {
      this.failed(`${this.repo(root)?.name ?? ''}: ${title}`, error)
      return false
    } finally {
      await this.refresh([root])
    }
  }

  failed(what: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    this.log.appendLine(`${new Date().toISOString()} ${what}\n${error instanceof GitError ? error.said : message}\n`)
    void vscode.window.showErrorMessage(`${what}. ${message}`, 'Show Details').then((picked) => { if (picked) this.log.show() })
  }

  dispose(): void {
    clearTimeout(this.timer)
    for (const one of this.own) one.dispose()
  }
}
