import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import * as vscode from 'vscode'
import { compare, linesOf } from './compare'
import type { Desk } from './desk'
import { canPart, fileAt, namesOf, type Change, type Repo } from './git'
import type { FromDiff, Looks, ToDiff } from './messages'
import { Painter } from './paint'

const LOOKS = 'git.difference'
const MOST = 4_000_000

/** A file as it was, for the editor to read. */
export const PAST = 'agent-panel-git'
export const past = (root: string, ref: string, of: string): vscode.Uri => vscode.Uri.from({ scheme: PAST, path: join(root, of), query: JSON.stringify({ root, ref, of }) })

interface Sides { id: number; key: string; eol: string; left: string[]; right: string[]; /** Its changes by name, when they can be committed one by one. */ names: string[] }

/** The difference of one file, in a tab of its own that the next file takes over. */
export class Difference implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined
  private readonly painter: Painter
  private file: { root: string; path: string } | undefined
  private shown: Sides | undefined
  private turn = 0
  private timer: NodeJS.Timeout | undefined
  /** What was last sent, so that a repository stirring does not redraw what has not changed. */
  private last = ''
  private ticked: Map<string, 'all' | string[]> | undefined
  private readonly own: vscode.Disposable[] = []

  constructor(
    private readonly context: vscode.ExtensionContext, private readonly desk: Desk,
    private readonly onTick: (root: string, path: string, on: boolean, parts?: string[]) => void,
    private readonly onShown: (root: string, path: string) => void,
  ) {
    this.painter = new Painter(join(context.extensionPath, 'media', 'git', 'onig.wasm'))
    const again = (): void => { this.last = ''; this.soon() }
    this.own.push(
      desk.onChange(() => this.soon()),
      vscode.workspace.onDidChangeTextDocument(({ document }) => { if (this.file && document.uri.fsPath === join(this.file.root, this.file.path)) this.soon() }),
      vscode.window.onDidChangeActiveColorTheme(again),
      vscode.workspace.onDidChangeConfiguration((event) => { if (['workbench.colorTheme', 'editor.tokenColorCustomizations', 'editor.lineHeight', 'editor.tabSize'].some((one) => event.affectsConfiguration(one))) again() }),
    )
  }

  async open(root: string, path: string): Promise<void> {
    this.file = { root, path }
    if (!this.panel) this.make()
    else if (!this.panel.visible) this.panel.reveal(undefined, true)
    await this.load()
  }

  /** The Commit view says what is ticked in it. */
  setTicked(ticked: Map<string, 'all' | string[]>): void { this.ticked = ticked; this.sendTick() }

  private key(): string { return this.file ? `${this.file.root}\0${this.file.path}` : '' }
  private sendTick(): void {
    const { file, shown, ticked } = this
    if (!ticked || !file) return
    const state = ticked.get(this.key())
    const names = shown?.key === this.key() ? shown.names : []
    // Ticked, and since written over: it is for the person to look at again.
    if (Array.isArray(state) && names.length > 0 && state.some((one) => !names.includes(one))) {
      const left = state.filter((one) => names.includes(one))
      this.onTick(file.root, file.path, left.length > 0, left)
      return
    }
    const blocks = names.map((one) => state === 'all' || (state?.includes(one) ?? false))
    this.send({ type: 'ticked', id: shown?.id ?? 0, on: state === 'all' ? 'all' : state ? 'some' : 'none', ...(names.length > 0 ? { blocks } : {}) })
  }

  private part({ id, block, on }: Extract<FromDiff, { type: 'part' }>): void {
    const { file, shown, ticked } = this
    const name = shown?.names[block]
    if (!file || !ticked || !shown || shown.id !== id || name === undefined) { this.sendTick(); return }
    const state = ticked.get(shown.key)
    const was = state === 'all' ? shown.names : state ?? []
    const now = shown.names.filter((one) => (one === name ? on : was.includes(one)))
    if (now.length === shown.names.length) this.onTick(file.root, file.path, true)
    else this.onTick(file.root, file.path, now.length > 0, now)
  }
  private send(message: ToDiff): void { void this.panel?.webview.postMessage(message) }
  private soon(): void { if (this.panel) { clearTimeout(this.timer); this.timer = setTimeout(() => void this.load(), 250) } }

  private make(): void {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'git')
    const panel = vscode.window.createWebviewPanel('agentPanel.difference', 'Difference', { viewColumn: vscode.ViewColumn.Active, preserveFocus: true }, { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true, enableFindWidget: true })
    this.panel = panel
    this.last = ''
    panel.onDidDispose(() => { this.panel = undefined; this.file = this.shown = undefined; this.turn++; clearTimeout(this.timer) })
    panel.webview.onDidReceiveMessage((message: FromDiff) => void this.take(message).catch((error) => this.desk.failed('Difference', error)))
    const at = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name))
    const nonce = randomBytes(16).toString('base64')
    panel.webview.html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${at('diff.css')}"></head><body><script nonce="${nonce}" src="${at('diff.js')}"></script></body></html>`
  }

  /** The files walked through with the arrows: those of the list the file itself is in. */
  private files(): { repo: Repo; change: Change }[] {
    const all = this.desk.repos.flatMap((repo) => repo.changes.map((change) => ({ repo, change })))
    const unknown = all.some(({ repo, change }) => change.kind === 'U' && repo.root === this.file?.root && change.path === this.file.path)
    return all.filter(({ change }) => (change.kind === 'U') === unknown && change.kind !== 'C')
  }

  private async load(): Promise<void> {
    const { file, panel } = this
    if (!file || !panel) return
    const turn = ++this.turn
    const gone = (): boolean => turn !== this.turn
    const { root, path } = file
    const repo = this.desk.repo(root)
    const change = repo?.changes.find((one) => one.path === path)
    panel.title = `Commit: ${basename(path)}`
    const files = this.files()
    const about = {
      name: repo?.name ?? '', path, from: change?.from ?? '', kind: change?.kind ?? 'M' as const, head: repo?.head.slice(0, 8) ?? '',
      at: files.findIndex((one) => one.repo.root === root && one.change.path === path), of: files.length,
    }
    const editor = vscode.workspace.getConfiguration('editor', vscode.Uri.file(join(root, path)))
    const looks = { split: true, fold: true, loose: false, ...this.context.globalState.get<Partial<Looks>>(LOOKS) }
    const page = { about, looks, lineHeight: editor.get('lineHeight', 0), tabSize: Number(editor.get('tabSize', 4)) || 4 }
    const say = (note: string): void => {
      const last = JSON.stringify([page, note])
      this.shown = undefined
      if (last !== this.last) { this.last = last; this.send({ type: 'note', ...page, note }) }
      this.sendTick()
    }
    if (!repo || !change) return say('This file has no changes any more.')

    const left = change.kind === 'A' || change.kind === 'U' ? '' : await fileAt(root, repo.head, change.from ?? path)
    let right = ''
    let language = ''
    let eol = '\n'
    try {
      if (change.kind === 'D') language = (await vscode.workspace.openTextDocument(past(root, repo.head, path))).languageId
      else {
        if ((await readFile(join(root, path))).subarray(0, 8000).includes(0)) throw new Error('binary')
        const document = await vscode.workspace.openTextDocument(join(root, path))
        ;[right, language] = [document.getText(), document.languageId]
        eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'
      }
    } catch { right = '\0' }
    if (gone()) return
    if (left.includes('\0') || right.includes('\0') || left.length > MOST || right.length > MOST) return say('This file cannot be shown as text.')

    const last = JSON.stringify([page, left, right, canPart(repo, change)])
    if (last === this.last) { this.sendTick(); return }
    this.last = last
    const key = `${root}\0${path}`
    const fresh = this.shown?.key !== key
    const [was, is] = [linesOf(left), linesOf(right)]
    const names = canPart(repo, change) && was.length > 0 && is.length > 0 ? namesOf(compare(was, is).blocks, was, is) : []
    const sides: Sides = { id: turn, key, eol, left: was, right: is, names }
    this.shown = sides
    this.send({ type: 'diff', ...page, id: turn, fresh, left: sides.left, right: sides.right })
    this.sendTick()
    if (fresh) this.onShown(root, path)

    try {
      const [a, b] = [await this.painter.paint(language, sides.left, gone), await this.painter.paint(language, sides.right, gone)]
      if (!gone()) this.send({ type: 'paint', id: turn, ...(a ? { left: a } : {}), ...(b ? { right: b } : {}) })
    } catch (error) { console.error('The difference stays plain:', error) }
  }

  private async take(message: FromDiff): Promise<void> {
    const { file } = this
    switch (message.type) {
      case 'ready': this.last = ''; this.shown = undefined; return this.load()
      case 'looks': await this.context.globalState.update(LOOKS, message.looks); return
      case 'step': {
        const files = this.files()
        const at = files.findIndex(({ repo, change }) => repo.root === file?.root && change.path === file.path)
        const next = files[at < 0 ? 0 : at + message.by]
        return next ? this.open(next.repo.root, next.change.path) : undefined
      }
      case 'tick': if (file) this.onTick(file.root, file.path, message.on); return
      case 'part': this.part(message); return
      case 'native': if (file) await vscode.commands.executeCommand('agentPanel.git.native', file); return
      case 'edit': {
        if (!file) return
        const at = new vscode.Position(Math.max(0, message.line), 0)
        await vscode.window.showTextDocument(vscode.Uri.file(join(file.root, file.path)), { selection: new vscode.Range(at, at), preview: false })
        return
      }
      case 'putBack': return this.putBack(message)
    }
  }

  /** One block of the file as it was in the last commit. */
  private async putBack({ id, l0, l1, r0, r1 }: Extract<FromDiff, { type: 'putBack' }>): Promise<void> {
    const { file, shown } = this
    if (!file || !shown || shown.id !== id) return
    const document = await vscode.workspace.openTextDocument(join(file.root, file.path))
    const before = document.getText()
    const lines = before.split(/\r\n|\n/)
    // What is on the page is what is put back: not a file that moved on meanwhile.
    if (before.replace(/^\uFEFF/, '') !== shown.right.join(shown.eol)) { this.soon(); return }
    lines.splice(r0, r1 - r0, ...shown.left.slice(l0, l1))
    const wasDirty = document.isDirty
    const write = async (text: string): Promise<boolean> => {
      const edit = new vscode.WorkspaceEdit()
      edit.replace(document.uri, new vscode.Range(0, 0, document.lineCount, 0), text)
      const done = await vscode.workspace.applyEdit(edit)
      // Edits the person has not saved are theirs to save.
      if (done && !wasDirty) await document.save()
      this.soon()
      return done
    }
    if (!await write(lines.join(shown.eol))) return
    const after = document.getText()
    void vscode.window.showInformationMessage(`Put back to the last commit in ${basename(file.path)}.`, 'Undo').then(async (picked) => {
      if (picked !== 'Undo') return
      if (document.getText() === after && !document.isClosed) await write(before)
      else void vscode.window.showWarningMessage(`${basename(file.path)} has changed since: undo it in the editor.`)
    })
  }

  dispose(): void {
    clearTimeout(this.timer)
    this.panel?.dispose()
    for (const one of this.own) one.dispose()
  }
}
