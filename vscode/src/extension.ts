import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import * as vscode from 'vscode'
import type { EditorRef, PanelKeyCommand } from '../../webview/src/protocol'
import { childEnv } from './cli'
import { FEATURES } from './features'
import { activateGit } from './git'
import { Hub } from './hub'
import type { Platform } from './platform'

const VIEW = 'agentPanel.chat'
const KEYS: PanelKeyCommand[] = ['newTab', 'closeTab', 'reopenTab', 'nextTab', 'previousTab', 'queue', 'terminal']
/** What the panel is asked to leave out: the plugin answers these, this extension does not (see host.ts). */
const LACKS = ['accounts', 'usageStats', 'designLogin', 'feedback', 'thanks', 'authorCard']
/** Whose assistant this is: the opening screens greet them by it. */
const BRAND = { name: "Foysal's Assistant", person: 'Foysal' }
const MAX_SELECTION = 20_000

const isDark = (): boolean =>
  vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark || vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast

class Panel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined
  private hub: Hub | undefined
  private outbox: unknown[] = []
  private flushTimer: NodeJS.Timeout | undefined
  private readonly log = vscode.window.createOutputChannel(BRAND.name)
  private readonly recent: string[] = []
  private readonly onceReady: ((hub: Hub) => void)[] = []
  private joined = false
  private dictating = false
  private lastEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor
  private readonly subscriptions: vscode.Disposable[] = [this.log]

  constructor(private readonly context: vscode.ExtensionContext) {
    const own = this.subscriptions
    let timer: NodeJS.Timeout | undefined
    const editorMoved = () => {
      clearTimeout(timer)
      timer = setTimeout(() => this.hub?.sendEditorContext(), 150)
    }
    own.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // Focus in the panel is no editor at all, and the file behind it is still the one being looked at.
        if (editor && editor.document.uri.scheme !== 'output') this.lastEditor = editor
        else if (vscode.window.visibleTextEditors.length === 0) this.lastEditor = undefined
        editorMoved()
      }),
      vscode.window.onDidChangeTextEditorSelection(editorMoved),
      vscode.window.onDidChangeActiveColorTheme(() => this.hub?.sendAppearance()),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('editor.fontFamily') || event.affectsConfiguration('editor.fontSize')) this.hub?.sendAppearance()
        if (event.affectsConfiguration('agentPanel.claudePath')) void this.hub?.receive({ type: 'checkAuth' })
      }),
    )
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const folder = vscode.workspace.workspaceFolders?.find((one) => one.uri.scheme === 'file')
    this.view = view
    this.joined = false
    this.outbox = []
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'webview')
    view.webview.options = { enableScripts: true, localResourceRoots: [media] }
    view.onDidDispose(() => { if (this.view === view) { this.view = undefined; this.joined = false; this.setFocused(false); this.cancelDictation() } })
    view.onDidChangeVisibility(() => { if (!view.visible) this.setFocused(false) })

    if (!folder) {
      view.webview.html = '<!doctype html><meta charset="utf-8"><body style="padding:16px;font:13px var(--vscode-font-family);color:var(--vscode-foreground)">Open a folder to start a conversation: the agent works inside one.</body>'
      return
    }
    this.hub ??= new Hub(this.platform(folder), FEATURES)
    view.webview.onDidReceiveMessage((payload: unknown) => {
      if (typeof payload !== 'string') return this.setFocused((payload as { focused?: boolean } | null)?.focused === true)
      let message
      try { message = JSON.parse(payload) } catch { return }
      const done = this.hub?.receive(message)
      if (message.type === 'ready') {
        void done
        this.joined = true
        // The page takes a message as soon as it has asked for the first, and what is added to a field has to
        // come after the drafts - which have just been sent.
        for (const work of this.onceReady.splice(0)) work(this.hub!)
      }
    })
    view.webview.html = this.html(view.webview, media)
  }

  /** For the panel's keys: `focusedView` of VS Code's own does not notice the focus inside a webview. */
  private setFocused(on: boolean): void {
    void vscode.commands.executeCommand('setContext', 'agentPanel.focused', on)
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64')
    const base = webview.asWebviewUri(media).toString()
    const policy = [
      "default-src 'none'", `script-src 'nonce-${nonce}' ${webview.cspSource}`, `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`, `img-src ${webview.cspSource} data: blob:`, `connect-src ${webview.cspSource} data: blob:`, `media-src ${webview.cspSource} data: blob:`,
    ].join('; ')
    const head = `
    <meta http-equiv="Content-Security-Policy" content="${policy}">
    <style>html { scrollbar-color: auto; } body { padding: 0 !important; margin: 0; }</style>
    <script nonce="${nonce}">
      window.__accLacks = ${JSON.stringify(LACKS)}
      window.__accBrand = ${JSON.stringify(BRAND)}
      window.__accNativeClipboard = true
      window.__accHostTheme = true
      ;(() => {
        const host = acquireVsCodeApi()
        window.__accSend = (payload) => host.postMessage(payload)
        const focused = () => host.postMessage({ focused: document.hasFocus() })
        window.addEventListener('focus', focused)
        window.addEventListener('blur', () => host.postMessage({ focused: false }))
        focused()
        window.addEventListener('message', (event) => { if (event.data && event.data.acc) window.__accReceive?.(event.data.acc) })
      })()
    </script>`
    return readFileSync(join(media.fsPath, 'index.html'), 'utf8')
      .replace('<html', `<html${isDark() ? '' : ' data-acc-theme="light"'}`)
      .replace(/(src|href)="\.\//g, `$1="${base}/`)
      .replace(/<script type="module"/g, `<script nonce="${nonce}" type="module"`)
      .replace(/<meta charset="UTF-8" \/>/, (meta) => meta + head)
  }

  private post(message: unknown): void {
    this.outbox.push(message)
    const { type, phase } = message as { type?: string; phase?: string }
    if (type === 'voiceState' && this.dictating !== (phase !== 'idle')) {
      this.dictating = phase !== 'idle'
      void vscode.commands.executeCommand('setContext', 'agentPanel.dictating', this.dictating)
    }
    // A batch a frame: a printing answer is hundreds of messages a second, and each on its own is a redraw.
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = undefined
      const batch = this.outbox
      this.outbox = []
      void this.view?.webview.postMessage({ acc: batch })
    }, 16)
  }

  private platform(folder: vscode.WorkspaceFolder): Platform {
    const cwd = folder.uri.fsPath
    const state = (scope: 'workspace' | 'global') => (scope === 'workspace' ? this.context.workspaceState : this.context.globalState)
    const config = () => vscode.workspace.getConfiguration('agentPanel')
    return {
      cwd,
      projectName: folder.name,
      version: String(this.context.extension.packageJSON.version),
      soundsDir: vscode.Uri.joinPath(this.context.extensionUri, 'media', 'sounds').fsPath,
      editorSoundsDir: join(vscode.env.appRoot, 'out/vs/platform/accessibilitySignal/browser/media'),
      language: vscode.env.language.split('-')[0] ?? 'en',
      storageDir: this.context.globalStorageUri.fsPath,
      secrets: {
        get: async (key) => this.context.secrets.get(key),
        set: async (key, value) => { await (value ? this.context.secrets.store(key, value) : this.context.secrets.delete(key)) },
      },
      warn: async (text, button) => (await vscode.window.showWarningMessage(text, ...(button ? [button] : []))) !== undefined,
      notify: (text) => void vscode.window.showInformationMessage(text),
      post: (message) => this.post(message),
      getState: (scope, key) => state(scope).get(key),
      setState: (scope, key, value) => void state(scope).update(key, value),
      claudePath: () => config().get('claudePath', ''),
      setClaudePath: (path) => void config().update('claudePath', path, vscode.ConfigurationTarget.Global),
      log: (text) => {
        const line = `${new Date().toISOString()} ${text}`
        this.recent.push(line)
        if (this.recent.length > 300) this.recent.shift()
        this.log.appendLine(line)
      },
      logText: () => this.recent.join('\n'),
      isDark,
      typography: () => {
        const editor = vscode.workspace.getConfiguration('editor')
        const first = editor.get('fontFamily', '').split(',')[0] ?? ''
        return { mono: first.trim().replace(/^['"]|['"]$/g, ''), size: editor.get('fontSize', 13) }
      },
      isWatched: () => Boolean(this.view?.visible) && vscode.window.state.focused,
      saveAll: async () => { await vscode.workspace.saveAll(false) },
      editorContext: () => this.editorContext(cwd),
      openFile: async (path, at) => {
        const uri = vscode.Uri.file(path)
        const stat = await vscode.workspace.fs.stat(uri)
        if (stat.type & vscode.FileType.Directory) { await vscode.commands.executeCommand('revealInExplorer', uri); return }
        let document
        try { document = await vscode.workspace.openTextDocument(uri) } catch {
          // A picture or another binary: the editor that can show it is VS Code's to pick.
          await vscode.commands.executeCommand('vscode.open', uri)
          return
        }
        let selection: vscode.Range | undefined
        if (at.line) selection = new vscode.Range(at.line - 1, (at.column ?? 1) - 1, (at.endLine ?? at.line) - 1, (at.endColumn ?? at.column ?? 1) - 1)
        else if (at.find) {
          const found = document.getText().indexOf(at.find)
          if (found >= 0) selection = new vscode.Range(document.positionAt(found), document.positionAt(found + at.find.length))
        }
        await vscode.window.showTextDocument(document, { preview: true, viewColumn: this.lastEditor?.viewColumn ?? vscode.ViewColumn.Active, ...(selection ? { selection } : {}) })
      },
      findByName: async (name) => {
        const pattern = new vscode.RelativePattern(folder, `**/${name.replace(/^\.?\//, '').replace(/[[\]{}*?]/g, '?')}`)
        return (await vscode.workspace.findFiles(pattern, '**/node_modules/**', 10)).map((uri) => uri.fsPath)
      },
      pickFiles: async () =>
        (await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFiles: true, canSelectFolders: process.platform === 'darwin', defaultUri: folder.uri, openLabel: 'Add' }))?.map((uri) => uri.fsPath) ?? [],
      saveImage: async (name, data) => {
        const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(folder.uri, name) })
        if (target) await vscode.workspace.fs.writeFile(target, data)
      },
      trash: async (path) => { await vscode.workspace.fs.delete(vscode.Uri.file(path), { useTrash: true }) },
      openExternal: (url) => void vscode.env.openExternal(vscode.Uri.parse(url, true)),
      openKeybindings: () => void vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', BRAND.name),
      openDevTools: () => void vscode.commands.executeCommand('workbench.action.webview.openDeveloperTools'),
      clipboardRead: async () => vscode.env.clipboard.readText(),
      clipboardWrite: (text) => void vscode.env.clipboard.writeText(text),
      terminal: ({ name, command, args, cwd: own, onClose }) => {
        const clean = childEnv()
        // A variable is taken out of a terminal only by naming it: absent ones are inherited.
        const env: Record<string, string | null> = { CLAUDECODE: null, CLAUDE_CODE_ENTRYPOINT: null, CLAUDE_CODE_SSE_PORT: null, ...(clean['PATH'] ? { PATH: clean['PATH'] } : {}) }
        const terminal = vscode.window.createTerminal({ name, cwd: own ?? cwd, shellPath: command, shellArgs: args, env })
        const closing = vscode.window.onDidCloseTerminal((closed) => {
          if (closed !== terminal) return
          closing.dispose()
          onClose?.()
        })
        return { show: () => terminal.show(), dispose: () => terminal.dispose() }
      },
    }
  }

  private editorContext(cwd: string): { ref: EditorRef; reminder: string } | undefined {
    const editor = vscode.window.activeTextEditor ?? this.lastEditor
    if (!editor || editor.document.isClosed || editor.document.uri.scheme !== 'file') return undefined
    const path = editor.document.uri.fsPath
    const ref: EditorRef = { path: vscode.workspace.asRelativePath(path, false), name: basename(path) }
    const wrap = (text: string) => `<system-reminder>\n${text} This may or may not be related to the current task.\n</system-reminder>`
    const { selection } = editor
    if (selection.isEmpty) return { ref, reminder: wrap(`The user opened the file ${path} in the IDE.`) }
    // A selection ending before the first character of a line does not include that line.
    const to = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1
    const from = selection.start.line + 1
    const text = editor.document.getText(selection)
    return {
      ref: { ...ref, from, to },
      reminder: wrap(`The user selected the lines ${from} to ${to} from ${path}:\n${text.slice(0, MAX_SELECTION)}${text.length > MAX_SELECTION ? '\n... (truncated)' : ''}\n\n`),
    }
  }

  async focus(): Promise<void> {
    await vscode.commands.executeCommand(`${VIEW}.focus`)
  }

  /** The panel may never have been opened: then what was asked for waits until its page is there. */
  private async withHub(work: (hub: Hub) => void): Promise<void> {
    if (this.joined && this.hub) work(this.hub)
    else this.onceReady.push(work)
    await this.focus()
  }

  async pressKey(command: PanelKeyCommand): Promise<void> {
    await this.withHub((hub) => hub.pressKey(command))
  }

  async toggleDictation(): Promise<void> {
    await this.withHub((hub) => void hub.receive(this.dictating ? { type: 'voiceStop' } : { type: 'voiceStart', mode: 'hold' }))
  }

  cancelDictation(): void {
    void this.hub?.receive({ type: 'voiceCancel' })
  }

  async sendSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor
    if (!editor || editor.document.uri.scheme !== 'file') return
    const path = editor.document.uri.fsPath
    const { start, end, isEmpty } = editor.selection
    if (isEmpty) return this.sendFiles([editor.document.uri])
    const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line
    const wholeLines = start.character === 0 && (end.character === 0 || end.character === editor.document.lineAt(end.line).text.length)
    await this.withHub((hub) => hub.addSelection({
      path, startLine: start.line + 1, startColumn: start.character + 1, endLine: last + 1,
      endColumn: last === end.line ? end.character + 1 : editor.document.lineAt(last).text.length + 1, wholeLines,
    }))
  }

  async sendFiles(uris: vscode.Uri[]): Promise<void> {
    const paths = uris.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath)
    if (paths.length) await this.withHub((hub) => hub.addPaths(paths))
  }

  showLog(): void {
    this.log.show()
  }

  dispose(): void {
    this.hub?.dispose()
    for (const one of this.subscriptions) one.dispose()
  }
}

export const activate = (context: vscode.ExtensionContext): void => {
  const panel = new Panel(context)
  const command = (id: string, work: (...args: any[]) => unknown) => vscode.commands.registerCommand(`agentPanel.${id}`, work)
  context.subscriptions.push(
    panel,
    vscode.window.registerWebviewViewProvider(VIEW, panel, { webviewOptions: { retainContextWhenHidden: true } }),
    command('focus', () => panel.focus()),
    command('showLog', () => panel.showLog()),
    command('dictate', () => panel.toggleDictation()),
    command('cancelDictation', () => panel.cancelDictation()),
    command('sendSelection',() => panel.sendSelection()),
    command('sendFile', (uri?: vscode.Uri, all?: vscode.Uri[]) => {
      const uris = all?.length ? all : uri ? [uri] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : []
      return panel.sendFiles(uris)
    }),
    ...KEYS.map((key) => command(key, () => panel.pressKey(key))),
  )
  activateGit(context, (uris) => panel.sendFiles(uris))
}

export const deactivate = (): void => {}
