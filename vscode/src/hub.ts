import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { EditorRef, FileEdit, PicturePlace, RewindCode, RewindRefusal, ShellMessage, WebviewMessage } from '../../webview/src/protocol'
import { claudeHome, findClaude, globalConfig, readJson, runClaude, runShell, type Executable } from './cli'
import type { Feature, HubAccess, MakeFeature } from './feature'
import { BUILT_IN, improveBody, SYSTEM_PROMPT } from './improve'
import { AFTER_SCENARIO_HEAD, BRIEFING, cliMode, launchArgs, panelMode } from './launch'
import type { Json, Platform } from './platform'
import { branchOf, commandHints, imageData, imageType, projectFiles, pullRequestOf } from './project'
import { bringBack, revert } from './revert'
import { anchorBefore, parentOf, uuidOf } from './rewinds'
import { runConversations, ScenarioConversations } from './scenario/store'
import { MAX_HITS, search } from './search'
import { ClaudeProcess } from './session'
import { Tab, type Pending, type Prompt, type SavedClosedTab, type SavedTab } from './tab'
import { agentTranscript, elsewhere, findAnywhere, history, lastModel, page, projectDirs, readLines, transcriptPath } from './transcripts'

type Incoming<T extends WebviewMessage['type']> = Extract<WebviewMessage, { type: T }>

const DECLINED = 'The user declined.'
const KEEP_PLANNING = 'The user wants to keep planning: refine the plan and show it again.'
const ASK_DISMISSED = "The user closed the question without picking an option and will answer in their own words. Don't ask it again - wait for their message."
const IN_CHAT: Record<Pending['kind'], string> = {
  ask: 'The user did not pick an option and wrote to you in the chat instead - their message comes right after this. Answer it; ask the question again only if you still need the answer.',
  plan: 'The user did not decide on the plan and wrote to you in the chat instead - their message comes right after this. Answer it and show the plan again if it still stands.',
  permission: 'The user neither allowed nor refused this and wrote to you in the chat instead - their message comes right after this. Read it before trying again.',
}
const SOUND_FILES: Record<string, string> = { trouble: 'trouble', rateLimit: 'rate-limit', extraUsage: 'extra-usage', permission: 'permission', question: 'question', plan: 'plan', turnFinished: 'turn-finished' }
const SERVICE_IDLE_MS = 60_000
const USAGE_EVERY_MS = 60_000

/** Answers to one question: from a phone, they go to the phone, and the panel's own search or history stays as it is. */
const ANSWERS: ReadonlySet<string> = new Set([
  'history', 'historyPage', 'searchResults', 'searchProgress', 'sideAnswer', 'sideProgress', 'rewindPreview', 'rewindOutcome', 'mcpSignIn', 'voiceGrant',
  'scenarioFetched', 'scenarioDrafted', 'scenarioSaved', 'scenarioStarted', 'scenarioOutcome', 'scenarioLog',
])

const words = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export class Hub {
  private tabs: Tab[] = []
  private active = 'main'
  private closed: SavedClosedTab[] = []
  private exe: Executable | undefined
  private searched: string[] = []
  private ready = false
  private loggedIn = false
  private service: { process: ClaudeProcess; timer: NodeJS.Timeout | undefined } | undefined
  private models: Json | undefined
  private usageAt = 0
  private loginTimer: NodeJS.Timeout | undefined
  private saveTimer: NodeJS.Timeout | undefined
  private searchId = ''
  private readonly asides = new Map<string, { tab: Tab; request: string }>()
  private readonly project = new Map<string, Json>()
  private disposed = false
  /** Set while a phone's message is handled: where the answer to it goes. */
  private readonly asker = new AsyncLocalStorage<((answer: Json) => void) | undefined>()

  private readonly features: Feature[]

  constructor(private readonly at: Platform, features: MakeFeature[] = []) {
    this.find()
    this.restore()
    const access: HubAccess = {
      at,
      executable: () => this.exe,
      tabs: () => this.tabs,
      activeTab: () => this.active,
      settingSources: () => this.settingSources(),
      bypassAllowed: () => this.bypassAllowed(),
      send: (message) => this.send(message),
      sendProject: (message) => this.sendProject(message),
      projectMessages: () => this.project,
      receive: (message, reply) => this.receive(message, reply),
    }
    this.features = features.map((make) => make(access))
  }

  /** A feature that falls over takes nothing else with it. */
  private each(work: (feature: Feature) => void): void {
    for (const feature of this.features ?? []) {
      try { work(feature) } catch (error) { this.at.log(`${feature.name}: ${String((error as Error)?.stack ?? error)}`) }
    }
  }

  private post(message: Json): void {
    this.at.post(message)
    this.each((feature) => feature.sent?.(message))
  }

  // --- Sending ---------------------------------------------------------------

  private send(message: ShellMessage): void {
    const reply = this.asker.getStore()
    if (reply && ANSWERS.has(message.type)) return reply(message)
    this.post(message)
  }

  /** Goes to the panel and is kept, so a page loaded later is handed the same conversation. */
  private record(tab: Tab, message: Json): void {
    this.post(tab.record(message))
  }

  /** The latest of its kind is kept for the next page. */
  private sendProject(message: ShellMessage): void {
    if (!(this.asker.getStore() && ANSWERS.has(message.type))) this.project.set(message.type, message)
    this.send(message)
  }

  /** Where a tab's agent works: the window's folder, unless the conversation came from another. */
  private cwdOf(tab: Tab | undefined): string { return tab?.data.cwd ?? this.at.cwd }

  private tab(id: string): Tab | undefined {
    return this.tabs.find((tab) => tab.id === id)
  }

  private sendSessions(): void {
    this.send({
      type: 'sessions',
      sessions: this.tabs.map((tab) => ({
        id: tab.id, title: tab.data.title, titleSource: tab.data.titleSource,
        kind: tab.data.parentId ? 'branch' : 'main',
        ...(tab.data.parentId ? { parentId: tab.data.parentId } : {}),
        groupId: tab.data.groupId, depth: tab.data.depth, status: tab.status, awaitsYou: tab.pending.size > 0,
        ...(tab.crashed ? { crashed: true } : {}),
      })),
    })
  }

  private setStatus(tab: Tab, state: 'idle' | 'running'): void {
    if (tab.status === state) return
    tab.status = state
    this.record(tab, { type: 'status', sessionId: tab.id, state })
    this.sendSessions()
  }

  private fail(tab: Tab, message: string): void {
    this.record(tab, { type: 'error', sessionId: tab.id, message })
  }

  // --- What is remembered ----------------------------------------------------

  private pref<T>(key: string, fallback: T): T {
    return this.at.getState<T>('global', key) ?? fallback
  }

  private setPref(key: string, value: unknown): void {
    this.at.setState('global', key, value)
  }

  private newTab(id: string, over: Partial<SavedTab> = {}): Tab {
    return new Tab({
      id, title: id === 'main' ? 'main session' : 'new session', titleSource: 'default', groupId: id, depth: 0, conversationId: '',
      model: this.startingModel(), effort: this.startingEffort(), mode: this.startingMode(), ...over,
    })
  }

  private restore(): void {
    const saved = this.at.getState<{ tabs: SavedTab[]; active: string; closed?: SavedClosedTab[] }>('workspace', 'tabs')
    this.closed = saved?.closed ?? []
    if (saved?.tabs?.length && this.pref('restoreTabs', true)) {
      this.tabs = saved.tabs.map((data) => new Tab(data))
      for (const tab of this.tabs) this.replay(tab)
      this.active = this.tab(saved.active) ? saved.active : this.tabs[0]!.id
    } else {
      this.tabs = [this.newTab('main')]
    }
  }

  private save(): void {
    this.saveTimer ??= setTimeout(() => this.saveNow(), 300)
  }

  private saveNow(): void {
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    this.at.setState('workspace', 'tabs', { tabs: this.tabs.map((tab) => tab.data), active: this.active, closed: this.closed })
  }

  /** The conversation a tab holds, read off disk into its feed. */
  private replay(tab: Tab): void {
    const { conversationId, fork } = tab.data
    const of = conversationId || fork?.parent
    const path = of ? transcriptPath(this.cwdOf(tab), of) : undefined
    if (!path) return
    let lines = readLines(path)
    if (!conversationId && fork?.at) {
      const end = lines.findIndex((line) => uuidOf(line) === fork.at || parseUuid(line) === fork.at)
      if (end >= 0) lines = lines.slice(0, end + 1)
    }
    const { entries, cursor } = page(lines)
    for (const event of entries) tab.record({ type: 'agent', sessionId: tab.id, replay: true, event })
    if (!conversationId && fork) tab.record({ type: 'agent', sessionId: tab.id, replay: true, event: { type: 'fork_seam', source: fork.source, title: fork.title, cut: fork.cut } })
    tab.record({ type: 'replayFinished', sessionId: tab.id, ...(cursor ? { cursor } : {}) })
  }

  // --- Preferences -----------------------------------------------------------

  private startingModel = (): string => this.pref('newTabModel', '') || this.pref('lastModel', '')
  private startingEffort = (): string => this.pref('newTabEffort', '') || this.pref('lastEffort', 'auto')

  private bypassAllowed(): boolean {
    const files = [join(claudeHome(), 'settings.json'), join(this.at.cwd, '.claude', 'settings.json'), join(this.at.cwd, '.claude', 'settings.local.json')]
    return files.every((file) => readJson(file)['permissions']?.disableBypassPermissionsMode !== 'disable')
  }

  /** The person's own choice, then their Claude Code settings - never the repository's, which is not theirs. */
  private startingMode(): string {
    const mode = panelMode(this.pref('mode', '') || readJson(join(claudeHome(), 'settings.json'))['permissions']?.defaultMode || '')
    return mode === 'bypassPermissions' && !this.bypassAllowed() ? 'manual' : mode
  }

  private settingSources = (): string => this.at.getState<string>('workspace', 'settingSources') ?? ''

  private sendSettingSources(): void {
    const own = ['settings.json', 'settings.local.json'].filter((name) => existsSync(join(this.at.cwd, '.claude', name))).map((name) => `.claude/${name}`)
    this.send({ type: 'settingSources', value: this.settingSources(), repository: own, supported: true })
  }

  private sendNewTabDefaults(): void {
    this.send({
      type: 'newTabDefaults', model: this.pref('newTabModel', ''), effort: this.pref('newTabEffort', ''), mode: this.startingMode(),
      startingModel: this.startingModel(), startingEffort: this.startingEffort(),
      unpinnedModel: this.pref('lastModel', ''), unpinnedEffort: this.pref('lastEffort', 'auto'),
    })
  }

  sendAppearance(): void {
    if (!this.ready) return
    const { mono, size } = this.at.typography()
    const font = this.pref('fontFamily', '')
    const textSize = this.pref('textSize', 0)
    this.send({ type: 'typography', monoFamily: font || mono, consoleMonoFamily: mono, fontFamily: font, uiFamily: '', lineHeight: 1.5, consoleSize: size, textSize, size: textSize || size })
    this.send({ type: 'theme', theme: this.pref('theme', ''), ideDark: this.at.isDark() })
  }

  sendEditorContext(): void {
    if (!this.ready) return
    const context = this.at.editorContext()
    this.send({ type: 'editorContext', ...(context ? { context: context.ref } : {}) })
  }

  // --- A page joins ----------------------------------------------------------

  private async attach(since: Record<string, number>): Promise<void> {
    this.ready = true
    this.send({
      type: 'init', projectName: this.at.projectName, workingDirectory: this.at.cwd, pluginVersion: this.at.version,
      preferences: {
        model: this.pref('lastModel', ''), effort: this.pref('lastEffort', 'auto'), mode: this.startingMode(),
        newTabModel: this.pref('newTabModel', ''), newTabEffort: this.pref('newTabEffort', ''),
        startingModel: this.startingModel(), startingEffort: this.startingEffort(),
        composerLayout: this.pref('composerLayout', ''), pasteCollapse: this.pref('pasteCollapse', ''), sendKey: this.pref('sendKey', ''),
        calmVivid: this.pref('calmVivid', 100), hiddenIndicators: this.pref('hiddenIndicators', []),
        language: this.pref('language', ''), ideLanguage: this.at.language,
        restoreTabs: this.pref('restoreTabs', true), shareEditor: this.pref('shareEditor', true), spellcheck: this.pref('spellcheck', true),
      },
      settingSources: this.settingSources(),
      sounds: this.pref('sounds', { muted: [], volumes: {} }),
      improve: { instructions: this.pref('improve', ''), builtIn: BUILT_IN },
    })
    for (const message of this.project.values()) this.post(message)
    this.sendSessions()
    this.send({ type: 'activeTab', sessionId: this.active })
    this.sendClosed()
    for (const tab of this.tabs) this.sendTab(tab, since[tab.id] ?? 0)
    this.send({ type: 'drafts', drafts: this.drafts() })
    this.send({ type: 'dockAnchor', anchor: 'right' })
    this.sendAppearance()
    this.sendEditorContext()
    this.send({ type: 'panelKeys', keys: panelKeys() })
    this.send({ type: 'accounts', accounts: [], current: '' })
    this.send({ type: 'customModels', models: this.pref('customModels', []) })
    this.send({ type: 'modeAvailability', bypassPermissions: this.bypassAllowed() })
    this.sendSettingSources()
    this.each((feature) => feature.attached?.())
    this.refreshProject()
    await this.checkAuth()
  }

  private sendTab(tab: Tab, since: number): void {
    const sessionId = tab.id
    const from = since > 0 && since <= tab.lastSeq ? since : 0
    const { entries, truncated } = tab.tail(from)
    this.send({ type: 'restoreStarted', sessionId, from, ...(truncated ? { truncated: true } : {}) })
    if (tab.context) this.send({ type: 'context', sessionId, ...tab.context })
    if (tab.data.fastMode !== undefined) this.send({ type: 'fastMode', sessionId, on: tab.data.fastMode })
    for (const entry of entries) this.post(entry)
    if (tab.text || tab.thinking) this.send({ type: 'streamingText', sessionId, text: tab.text, thinking: tab.thinking })
    this.send({ type: 'pins', sessionId, pins: tab.data.pins ?? [] })
    this.send({ type: 'restoreFinished', sessionId, upTo: tab.lastSeq })
    if (tab.queue.length) this.sendQueue(tab)
    if (tab.terminal) this.send({ type: 'terminal', sessionId, state: 'here' })
    this.sendSettingsOf(tab)
  }

  private sendSettingsOf(tab: Tab): void {
    const sessionId = tab.id
    this.send({ type: 'effort', sessionId, effort: tab.data.effort || 'auto' })
    this.send({ type: 'model', sessionId, model: tab.data.model, applied: true, born: true })
    this.send({ type: 'mode', sessionId, mode: tab.data.mode, applied: true })
    this.send({ type: 'conversation', sessionId, conversationId: tab.data.conversationId })
    this.send({ type: 'account', sessionId, accountId: '' })
  }

  /** The bytes of a pasted picture are not saved with the draft, only where they were put. */
  private drafts(): Record<string, { tokens?: unknown; quotes?: unknown }> {
    const drafts: Record<string, { tokens?: unknown; quotes?: unknown }> = {}
    for (const tab of this.tabs) {
      const draft = tab.data.draft
      if (!draft) continue
      const tokens = Array.isArray(draft.tokens)
        ? draft.tokens.flatMap((token: Json) => {
            const chip = token?.['chip']
            if (token?.['kind'] !== 'chip' || chip?.kind !== 'img' || !chip.path || chip.data) return [token]
            const data = imageData(chip.path)
            return data ? [{ ...token, chip: { ...chip, data } }] : []
          })
        : draft.tokens
      drafts[tab.id] = { ...draft, tokens }
    }
    return drafts
  }

  private refreshProject(): void {
    this.sendProject({ type: 'files', files: projectFiles(this.at.cwd) })
    this.sendProject({ type: 'commandHints', hints: commandHints(this.at.cwd) })
    void (async () => {
      const branch = await branchOf(this.at.cwd)
      this.sendProject({ type: 'project', ...(branch ? { gitBranch: branch } : {}) })
      const pull = branch ? await pullRequestOf(this.at.cwd) : undefined
      if (pull) this.sendProject({ type: 'project', gitBranch: branch, pullRequest: pull.number, pullRequestUrl: pull.url })
    })()
  }

  // --- The executable and the sign-in ----------------------------------------

  private find(): void {
    const { found, searched } = findClaude(this.at.claudePath())
    this.exe = found
    this.searched = searched
  }

  async checkAuth(): Promise<void> {
    if (!this.exe) this.find()
    const exe = this.exe
    if (!exe) return this.sendProject({ type: 'auth', installed: false, loggedIn: false, accountId: '', searched: this.searched })
    const { stdout } = await runClaude(exe, ['auth', 'status', '--json'], this.at.cwd, { timeout: 20_000 })
    let status: Json = {}
    try { status = JSON.parse(stdout) } catch { this.at.log(`auth status was not read: ${stdout.slice(0, 200)}`) }
    const was = this.loggedIn
    this.loggedIn = status['loggedIn'] === true
    this.sendProject({
      type: 'auth', installed: true, loggedIn: this.loggedIn, email: status['email'] ?? '', plan: status['subscriptionType'] ?? status['authMethod'] ?? '',
      accountId: '', executablePath: exe.path,
    })
    if (this.loggedIn && (!was || !this.models)) {
      clearInterval(this.loginTimer)
      void this.refreshModels()
      void this.refreshUsage()
    }
  }

  private signIn(command: 'login' | 'logout'): void {
    if (!this.exe) return
    this.at.terminal({ name: `claude ${command}`, command: this.exe.command, args: [...this.exe.prefix, 'auth', command], onClose: () => void this.checkAuth() }).show()
    clearInterval(this.loginTimer)
    const until = Date.now() + 10 * 60_000
    this.loginTimer = setInterval(() => {
      if (Date.now() > until) return clearInterval(this.loginTimer)
      void this.checkAuth()
    }, 3000)
    if (command === 'logout') this.service?.process.kill()
  }

  // --- Questions about the CLI rather than a conversation --------------------

  /**
   * A process nobody talks in, for the questions asked before any conversation has one of its own. It speaks
   * no turn and leaves no transcript, and goes away by itself.
   */
  private ask(request: Json, timeout = 40_000, tab = this.tab(this.active)): Promise<Json> {
    if (tab?.process?.alive) return tab.process.control(request, { timeout })
    const exe = this.exe
    if (!exe) return Promise.reject(new Error('CLAUDE_NOT_FOUND'))
    if (!this.service?.process.alive) {
      const args = ['--print', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json', '--no-session-persistence', '--permission-prompt-tool', 'stdio']
      this.service = {
        timer: undefined,
        process: new ClaudeProcess(exe, args, this.at.cwd, {}, {
          line: () => {}, cancelled: () => {}, exited: () => {},
          request: (id) => this.service?.process.refuse(id, 'nobody is here'),
          diagnostic: (text) => this.at.log(`service: ${text}`),
        }),
      }
    }
    const { service } = this
    clearTimeout(service.timer)
    return service.process.control(request, { timeout }).finally(() => {
      clearTimeout(service.timer)
      service.timer = setTimeout(() => service.process.kill(), SERVICE_IDLE_MS)
    })
  }

  private async refreshModels(): Promise<void> {
    try {
      const answer = await this.ask({ subtype: 'list_models' })
      const models = (answer['models'] ?? []).map((model: Json) => ({
        value: String(model['value'] ?? ''), label: model['displayName'] ?? model['value'], description: model['description'] ?? '', resolved: model['resolvedModel'] ?? '',
        ...(model['disabled'] ? { disabled: true } : {}), ...(model['supportsFastMode'] ? { fast: true } : {}),
      }))
      if (models.length === 0) return
      this.models = models
      this.sendProject({ type: 'models', models, account: '' })
    } catch (error) { this.at.log(`models: ${words(error)}`) }
  }

  private async refreshUsage(): Promise<void> {
    if (!this.loggedIn || Date.now() - this.usageAt < 10_000) return
    this.usageAt = Date.now()
    try {
      const limits = (await this.ask({ subtype: 'get_usage' }))['rate_limits'] ?? {}
      const window = (one: Json | null | undefined) => one && typeof one['utilization'] === 'number' ? { percent: one['utilization'], resets: one['resets_at'] ?? '' } : undefined
      const session = window(limits.five_hour)
      const week = window(limits.seven_day)
      const models = [
        ...(limits.model_scoped ?? []).map((row: Json) => ({ label: row['display_name'] ?? '', percent: row['utilization'], resets: row['resets_at'] ?? '' })),
        ...(limits.model_scoped?.length ? [] : limits.limits ?? []).filter((row: Json) => row['kind'] === 'weekly_scoped').map((row: Json) => ({ label: row['scope']?.model?.display_name ?? '', percent: row['percent'] ?? row['utilization'], resets: row['resets_at'] ?? '' })),
      ].filter((row) => row.label && typeof row.percent === 'number')
      this.sendProject({ type: 'usage', account: '', ...(session ? { session } : {}), ...(week ? { week } : {}), models })
    } catch (error) { this.at.log(`usage: ${words(error)}`) }
  }

  private async refreshContext(tab: Tab): Promise<void> {
    try {
      const answer = await tab.process?.control({ subtype: 'get_context_usage' })
      if (!answer || typeof answer['totalTokens'] !== 'number' || !answer['maxTokens']) return
      tab.context = { used: answer['totalTokens'], max: answer['maxTokens'] }
      tab.data.context = tab.context
      this.save()
      this.send({ type: 'context', sessionId: tab.id, ...tab.context })
    } catch (error) { this.at.log(`context: ${words(error)}`) }
  }

  // --- A conversation's process ----------------------------------------------

  private start(tab: Tab): ClaudeProcess | undefined {
    if (tab.process?.alive) return tab.process
    if (!this.exe) this.find()
    if (!this.exe) {
      this.fail(tab, 'CLAUDE_NOT_FOUND')
      return undefined
    }
    const { data } = tab
    const cwd = this.cwdOf(tab)
    if (!existsSync(cwd)) {
      this.fail(tab, `The folder of this conversation is not there: ${cwd}`)
      return undefined
    }
    const resumable = data.conversationId && transcriptPath(cwd, data.conversationId) ? data.conversationId : ''
    const args = launchArgs({
      model: data.model, effort: data.effort, mode: data.mode, settingSources: this.settingSources(), bypassAllowed: this.bypassAllowed(),
      ...(resumable ? { resume: resumable } : data.fork ? { fork: data.fork } : {}),
      ...(data.afterHead ? { briefing: `${BRIEFING} ${AFTER_SCENARIO_HEAD}` } : {}),
    })
    if (this.pref('suggestions', true)) args.push('--prompt-suggestions')
    const env: Record<string, string> = { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' }
    if (globalConfig()['fileCheckpointingEnabled'] !== false) env['CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING'] = '1'

    const process: ClaudeProcess = new ClaudeProcess(this.exe, args, cwd, env, {
      line: (event) => { if (tab.process === process) this.onLine(tab, event) },
      request: (id, request) => { if (tab.process === process) this.onRequest(tab, id, request) },
      cancelled: (id) => { if (tab.process === process) this.onCancelled(tab, id) },
      exited: (code, stderr) => { if (tab.process === process) this.onExit(tab, code, stderr) },
      diagnostic: (text) => this.at.log(`${tab.id}: ${text}`),
    })
    tab.process = process
    tab.crashed = false
    if (data.effort === 'ultracode') this.applyEffort(tab)
    if (data.fastMode) void process.control({ subtype: 'apply_flag_settings', settings: { fastMode: true } }).catch(() => {})
    return process
  }

  private drop(tab: Tab): void {
    tab.process?.kill()
    tab.process = undefined
    this.withdrawAll(tab)
    tab.text = ''
    tab.thinking = ''
  }

  private onExit(tab: Tab, code: number, stderr: string): void {
    tab.process = undefined
    tab.crashed = true
    this.withdrawAll(tab)
    if (stderr) this.fail(tab, stderr)
    this.record(tab, { type: 'processExited', sessionId: tab.id, exitCode: code })
    tab.text = ''
    tab.thinking = ''
    this.setStatus(tab, 'idle')
    this.sendSessions()
  }

  private onLine(tab: Tab, event: Json): void {
    this.each((feature) => feature.line?.(tab, event))
    const type = event['type']
    const own = !event['parent_tool_use_id']

    if (event['session_id'] && own && type !== 'conversation_reset' && event['session_id'] !== tab.data.conversationId) {
      tab.data.conversationId = event['session_id']
      delete tab.data.fork
      this.send({ type: 'conversation', sessionId: tab.id, conversationId: tab.data.conversationId })
      this.save()
    }

    if (type === 'system' && event['subtype'] === 'commands_changed') return
    if (type === 'system' && event['subtype'] === 'init' && Array.isArray(event['slash_commands'])) {
      this.sendProject({ type: 'commands', commands: event['slash_commands'] })
    }

    // The CLI starts turns of its own accord too: a background task reports, a queued message is taken up.
    const works = own && (type === 'assistant' || type === 'stream_event' || (type === 'system' && event['subtype'] === 'init' && !event['task_id']))
    if (works && tab.status === 'idle') this.setStatus(tab, 'running')

    if (type === 'conversation_reset') {
      tab.epoch++
      tab.wipe()
      tab.data.conversationId = event['new_conversation_id'] ?? ''
      delete tab.data.afterHead
      tab.data.title = 'new session'
      tab.data.titleSource = 'default'
      tab.data.pins = []
      tab.titleAsked = false
      this.record(tab, { type: 'agent', sessionId: tab.id, event })
      this.send({ type: 'conversation', sessionId: tab.id, conversationId: tab.data.conversationId })
      this.sendSessions()
      this.save()
      return
    }

    if (type === 'stream_event') {
      const delta = event['event']?.delta
      if (own && delta?.type === 'text_delta') tab.text += delta.text ?? ''
      if (own && delta?.type === 'thinking_delta') tab.thinking += delta.thinking ?? ''
      if (own && event['event']?.type === 'message_start') tab.text = tab.thinking = ''
      this.post({ type: 'agent', sessionId: tab.id, event })
      return
    }

    if (type === 'assistant' && own) tab.text = tab.thinking = ''
    this.record(tab, { type: 'agent', sessionId: tab.id, event })

    if (type === 'result') {
      tab.text = tab.thinking = ''
      this.setStatus(tab, 'idle')
      void this.refreshContext(tab)
      if (Date.now() - this.usageAt > USAGE_EVERY_MS) void this.refreshUsage()
      void branchOf(this.at.cwd).then((branch) => {
        const known = this.project.get('project')
        if (branch && known?.['gitBranch'] !== branch) this.sendProject({ type: 'project', gitBranch: branch })
      })
      this.nextInQueue(tab)
    }
  }

  // --- Messages --------------------------------------------------------------

  private async prompt(tab: Tab, prompt: Prompt): Promise<void> {
    if (tab.terminal) { tab.queue.push(prompt); return this.sendQueue(tab) }
    // A command is not taken up inside a running turn, so it waits for the end of it.
    if (tab.status === 'running' && prompt.text.startsWith('/')) { tab.queue.push(prompt); return this.sendQueue(tab) }

    const uuid = prompt.uuid ?? randomUUID()
    const context = prompt.editor ? this.at.editorContext() : undefined
    const editor: EditorRef | undefined = context?.ref
    this.record(tab, {
      type: 'promptEcho', sessionId: tab.id, id: prompt.id, uuid, tokens: prompt.tokens ?? [{ kind: 'text', value: prompt.text }], quotes: prompt.quotes ?? [],
      ...(prompt.steering ? { steering: true } : {}), ...(editor ? { editor } : {}),
    })
    this.setStatus(tab, 'running')
    await this.at.saveAll().catch((error) => this.at.log(`saving: ${words(error)}`))
    if (!this.tabs.includes(tab)) return

    const process = this.start(tab)
    if (!process) return this.setStatus(tab, 'idle')
    for (const pending of [...tab.pending.values()]) this.settle(tab, pending, { behavior: 'deny', message: IN_CHAT[pending.kind] }, pending.kind === 'permission' ? 'deny' : pending.kind === 'plan' ? 'keepPlanning' : 'dismissed')
    const untold = tab.data.afterHead === 'untold' && !prompt.text.startsWith('/')
    const text = untold ? `${AFTER_SCENARIO_HEAD}\n\n${prompt.text}` : prompt.text
    const content = [
      ...(text ? [{ type: 'text', text }] : []),
      ...prompt.images.map(({ mediaType, data }) => ({ type: 'image', source: { type: 'base64', media_type: mediaType, data: data.replace(/^data:[^,]*,/, '') } })),
      ...(context ? [{ type: 'text', text: context.reminder }] : []),
    ]
    if (!process.write({ type: 'user', uuid, message: { role: 'user', content } })) return this.setStatus(tab, 'idle')
    if (untold) {
      tab.data.afterHead = 'told'
      new ScenarioConversations(this.at.cwd).release(tab.data.conversationId)
    }
    this.send({ type: 'promptReceived', sessionId: tab.id, id: prompt.id })
    if (!tab.titleAsked && prompt.text.length >= 10 && !prompt.text.startsWith('/')) void this.askTitle(tab, process, prompt.text)
    this.save()
  }

  private async askTitle(tab: Tab, process: ClaudeProcess, text: string): Promise<void> {
    if (tab.data.titleSource === 'llm' || tab.data.titleSource === 'user') return
    tab.titleAsked = true
    const { epoch } = tab
    try {
      const { title } = await process.control({ subtype: 'generate_session_title', description: text.slice(0, 1000), persist: true }, { timeout: 60_000 })
      if (!title || tab.epoch !== epoch || !tab.rename(title, 'llm')) return
      this.send({ type: 'sessionTitle', sessionId: tab.id, title })
      this.sendSessions()
      this.save()
    } catch (error) { this.at.log(`title: ${words(error)}`) }
  }

  private sendQueue(tab: Tab): void {
    this.send({
      type: 'queue', sessionId: tab.id,
      items: tab.queue.map(({ id, text, images, tokens, quotes }) => ({ id, text, images: images.length, tokens, ...(quotes ? { quotes } : {}) })),
    })
  }

  private nextInQueue(tab: Tab): void {
    if (tab.status !== 'idle' || tab.terminal) return
    const next = tab.queue.shift()
    if (!next) return
    this.sendQueue(tab)
    void this.prompt(tab, next)
  }

  // --- Questions to the person -----------------------------------------------

  private onRequest(tab: Tab, requestId: string, request: Json): void {
    if (request['subtype'] !== 'can_use_tool') {
      tab.process?.refuse(requestId, 'not supported by this client')
      return
    }
    const tool: string = request['tool_name'] ?? ''
    const input: Json = request['input'] ?? {}
    const kind: Pending['kind'] = tool === 'ExitPlanMode' ? 'plan' : tool === 'AskUserQuestion' ? 'ask' : 'permission'
    const cardId = kind === 'permission' ? requestId : request['tool_use_id'] ?? requestId
    tab.pending.set(requestId, { kind, requestId, cardId, input, tool, suggestions: request['permission_suggestions'] ?? [] })
    if (kind === 'permission') {
      const path = input['file_path'] ?? input['notebook_path']
      const target = path ? `wants to edit ${basename(path)}` : input['command'] ? 'wants to run a command' : input['url'] ? 'wants to reach the network' : `wants to use ${tool}`
      this.record(tab, {
        type: 'permission', id: cardId, sessionId: tab.id, toolName: tool, target, command: String(input['command'] ?? input['url'] ?? path ?? tool), mode: tab.data.mode,
        ...(request['decision_reason'] ? { reason: String(request['decision_reason']) } : {}),
        ...(request['suppress_always_allow_rule'] ? { rememberable: false } : {}),
        ...(request['agent_id'] ? { agentId: request['agent_id'] } : {}),
      })
    }
    this.sendSessions()
  }

  private settle(tab: Tab, pending: Pending, response: Json | undefined, outcome: string): void {
    if (!tab.pending.delete(pending.requestId)) return
    if (response) tab.process?.respond(pending.requestId, response)
    const common = { sessionId: tab.id, id: pending.cardId }
    if (pending.kind === 'permission') this.record(tab, { type: 'permissionResolved', ...common, decision: outcome })
    else if (pending.kind === 'plan') this.record(tab, { type: 'planResolved', ...common, decision: outcome })
    else this.record(tab, { type: 'askResolved', ...common, outcome })
    this.sendSessions()
  }

  private onCancelled(tab: Tab, requestId: string): void {
    const pending = tab.pending.get(requestId)
    if (pending) this.settle(tab, pending, undefined, 'withdrawn')
  }

  private withdrawAll(tab: Tab): void {
    for (const pending of [...tab.pending.values()]) this.settle(tab, pending, undefined, 'withdrawn')
  }

  private card(tab: Tab | undefined, id: string, kind: Pending['kind']): Pending | undefined {
    return tab ? [...tab.pending.values()].find((one) => one.cardId === id && one.kind === kind) : undefined
  }

  private decidePermission({ id, decision }: Incoming<'permissionDecision'>): void {
    const tab = this.tabs.find((one) => this.card(one, id, 'permission'))
    const pending = this.card(tab, id, 'permission')
    if (!tab || !pending) return
    if (decision === 'deny') return this.settle(tab, pending, { behavior: 'deny', message: DECLINED }, 'deny')
    const rules = pending.suggestions.filter((one) => one['type'] === 'addRules')
    const always = rules.length ? rules : [{ type: 'addRules', rules: [{ toolName: pending.tool }], behavior: 'allow', destination: 'localSettings' }]
    this.settle(tab, pending, { behavior: 'allow', updatedInput: pending.input, ...(decision === 'always' ? { updatedPermissions: always } : {}) }, decision)
  }

  private async decidePlan(tab: Tab, message: Incoming<'planDecision'>): Promise<void> {
    const pending = this.card(tab, message.id, 'plan')
    if (!pending) {
      if (message.message?.trim()) await this.prompt(tab, { id: randomUUID(), text: message.message, images: [] })
      return
    }
    if (message.decision === 'approve') {
      this.settle(tab, pending, { behavior: 'allow', updatedInput: pending.input }, 'approve')
      // The plugin drops every check here. A plan is approved for what it says, which is edits: commands still ask.
      await this.changeMode(tab, 'acceptEdits')
    } else this.settle(tab, pending, { behavior: 'deny', message: message.message?.trim() || KEEP_PLANNING }, 'keepPlanning')
  }

  // --- Model, effort, mode ---------------------------------------------------

  private async changeModel(tab: Tab, model: string): Promise<void> {
    const before = tab.data.model
    try {
      if (tab.process?.alive) await tab.process.control({ subtype: 'set_model', model: model || 'default' })
      tab.data.model = model
      // A choice made on a phone is for that conversation, not for the desk's next one.
      if (!this.asker.getStore()) this.setPref('lastModel', model)
      this.send({ type: 'model', sessionId: tab.id, model, applied: true })
      this.sendNewTabDefaults()
      if (tab.process?.alive) void this.refreshContext(tab)
    } catch (error) {
      this.send({ type: 'model', sessionId: tab.id, model: before, applied: false, error: words(error) })
    }
    this.save()
  }

  private async changeMode(tab: Tab, mode: string): Promise<void> {
    const before = tab.data.mode
    try {
      if (tab.process?.alive) await tab.process.control({ subtype: 'set_permission_mode', mode: cliMode(mode) })
      tab.data.mode = mode
      this.send({ type: 'mode', sessionId: tab.id, mode, applied: true })
    } catch (error) {
      this.send({ type: 'mode', sessionId: tab.id, mode: before, applied: false, error: words(error) })
    }
    this.save()
  }

  private applyEffort(tab: Tab): void {
    const effort = tab.data.effort
    const settings = effort === 'ultracode' ? { effortLevel: 'xhigh', ultracode: true } : { effortLevel: !effort || effort === 'auto' ? null : effort, ultracode: false }
    void tab.process?.control({ subtype: 'apply_flag_settings', settings }).catch((error) => this.at.log(`effort: ${words(error)}`))
  }

  // --- Tabs ------------------------------------------------------------------

  private openTab(message: Incoming<'newSession'>): void {
    if (this.tab(message.sessionId)) return
    const parent = message.parentId ? this.tab(message.parentId) : undefined
    const over: Partial<SavedTab> = {
      ...(message.title ? { title: message.title, titleSource: 'heuristic' } : {}),
      ...(message.model !== undefined ? { model: message.model } : {}),
      ...(message.effort !== undefined ? { effort: message.effort } : {}),
      ...(message.mode !== undefined ? { mode: message.mode } : {}),
    }
    if (message.kind !== 'branch' || !parent) {
      this.tabs.push(this.newTab(message.sessionId, over))
    } else {
      const { data } = parent
      const tab = this.newTab(message.sessionId, {
        title: 'fork', parentId: parent.id, groupId: data.groupId, depth: data.depth + 1, model: data.model, effort: data.effort, mode: data.mode,
        ...(data.fastMode !== undefined ? { fastMode: data.fastMode } : {}), ...over,
      })
      // The point is pinned now: the parent may well go on before the fork says its first word.
      const of = data.conversationId || data.fork?.parent
      if (data.cwd) tab.data.cwd = data.cwd
      const path = of ? transcriptPath(this.cwdOf(parent), of) : undefined
      if (of && path) {
        const lines = readLines(path)
        const at = message.before ? anchorBefore(lines, message.before) : data.conversationId ? lastMessage(lines) : data.fork?.at
        if (at !== null) tab.data.fork = { parent: of, ...(at ? { at } : {}), source: parent.id, title: data.title, cut: Boolean(message.before) }
        if (message.before && message.code) void parent.process?.control({ subtype: 'rewind_files', user_message_id: message.before, dry_run: false }).catch((error) => this.fail(tab, words(error)))
        tab.context = parent.context
      }
      const last = this.tabs.map((one) => one.data.groupId).lastIndexOf(data.groupId)
      this.tabs.splice(last + 1, 0, tab)
      this.replay(tab)
    }
    if (!this.asker.getStore()) this.active = message.sessionId
    this.sendSessions()
    this.sendTab(this.tab(message.sessionId)!, 0)
    this.save()
  }

  private closeTab(id: string): void {
    const tab = this.tab(id)
    if (!tab) return
    const at = this.tabs.indexOf(tab)
    this.drop(tab)
    tab.terminal?.dispose()
    this.tabs.splice(at, 1)
    if (tab.data.conversationId || tab.data.fork) {
      this.remember({ key: randomUUID(), kind: tab.data.parentId ? 'fork' : 'chat', title: tab.data.title, closedAt: Date.now(), ...(tab.data.conversationId ? { conversationId: tab.data.conversationId } : {}), tab: tab.data })
    }
    // A group whose first tab is gone is led by the next one.
    const group = this.tabs.filter((one) => one.data.groupId === id)
    if (group.length) for (const one of group) one.data.groupId = group[0]!.id
    if (this.tabs.length === 0) this.active = ''
    else if (this.active === id) this.active = this.tabs[Math.min(at, this.tabs.length - 1)]!.id
    this.sendSessions()
    this.save()
  }

  private remember(tab: SavedClosedTab): void {
    this.closed = [tab, ...this.closed.filter((one) => !tab.conversationId || one.conversationId !== tab.conversationId)].slice(0, 20)
    this.sendClosed()
    this.save()
  }

  private sendClosed(): void {
    this.send({ type: 'closedTabs', tabs: this.closed.map(({ tab: _, ...shown }) => shown) })
  }

  private reopen({ open, key }: Incoming<'reopenTab'>): void {
    const found = this.closed.find((one) => (key ? one.key === key : !(one.id && open.includes(one.id))))
    if (!found) return
    this.closed = this.closed.filter((one) => one !== found)
    this.sendClosed()
    if (found.kind === 'panel') {
      this.save()
      return this.send({ type: 'tabReopened', ...(found.id ? { panel: found.id } : {}) })
    }
    const standing = this.tabs.find((one) => found.conversationId && one.data.conversationId === found.conversationId)
    let tab = standing
    if (!tab && found.tab) {
      const { data } = { data: { ...found.tab } }
      if (this.tab(data.id)) data.id = `session-${Date.now()}`
      // Back into its own group when that is still there, at the end of the strip when it is not.
      const last = this.tabs.map((one) => one.data.groupId).lastIndexOf(data.groupId)
      if (last < 0) { data.groupId = data.id; data.depth = 0 }
      tab = new Tab(data)
      this.tabs.splice(last < 0 ? this.tabs.length : last + 1, 0, tab)
      this.replay(tab)
      this.sendSessions()
      this.sendTab(tab, 0)
      if (data.draft) this.send({ type: 'drafts', drafts: this.drafts() })
    }
    if (!tab) return
    this.active = tab.id
    this.save()
    this.send({ type: 'tabReopened', sessionId: tab.id })
  }

  private moveGroup({ groupId, beforeGroupId }: Incoming<'reorderGroups'>): void {
    const moved = this.tabs.filter((tab) => tab.data.groupId === groupId)
    const rest = this.tabs.filter((tab) => tab.data.groupId !== groupId)
    const at = beforeGroupId ? rest.findIndex((tab) => tab.data.groupId === beforeGroupId) : -1
    rest.splice(at < 0 ? rest.length : at, 0, ...moved)
    this.tabs = rest
    this.sendSessions()
    this.save()
  }

  private moveTab({ sessionId, beforeSessionId }: Incoming<'reorderTabs'>): void {
    const tab = this.tab(sessionId)
    if (!tab) return
    const group = this.tabs.filter((one) => one.data.groupId === tab.data.groupId)
    if (group.length < 3 || group[0] === tab || group[0]!.id === beforeSessionId) return
    const rest = this.tabs.filter((one) => one !== tab)
    const at = beforeSessionId ? rest.findIndex((one) => one.id === beforeSessionId) : rest.map((one) => one.data.groupId).lastIndexOf(tab.data.groupId) + 1
    if (at < 0) return
    rest.splice(at, 0, tab)
    this.tabs = rest
    this.sendSessions()
    this.save()
  }

  private resume(tab: Tab, message: Incoming<'resumeSession'>): void {
    const here = transcriptPath(this.at.cwd, message.conversationId)
    // Only at the desk: a phone was let into this project, not into every other.
    const away = here || this.asker.getStore() ? undefined : findAnywhere(message.conversationId)
    const path = here ?? away?.path
    if (!path) return this.fail(tab, 'This conversation is no longer on disk.')
    if (away && !existsSync(away.folder)) return this.fail(tab, `The folder of this conversation is not there: ${away.folder}`)
    this.drop(tab)
    this.setStatus(tab, 'idle')
    tab.epoch++
    tab.wipe()
    tab.queue = []
    tab.context = undefined
    delete tab.data.context
    tab.titleAsked = true
    tab.crashed = false
    Object.assign(tab.data, { conversationId: message.conversationId, pins: [], title: message.title || 'session', titleSource: message.titleSource ?? 'heuristic' })
    delete tab.data.fork
    delete tab.data.cwd
    if (away) {
      tab.data.cwd = away.folder
      this.at.notify?.(`This conversation goes on in its own folder: ${away.folder}`)
    }
    delete tab.data.afterHead
    if (message.wasScenarioHead) tab.data.afterHead = 'untold'
    const model = lastModel(readLines(path))
    if (model) tab.data.model = model
    this.send({ type: 'sessionReset', sessionId: tab.id })
    this.sendQueue(tab)
    this.sendSessions()
    this.replay(tab)
    this.sendTab(tab, 0)
    this.save()
  }

  private async nameSession(tab: Tab, raw: string): Promise<void> {
    const title = raw.replace(/\s+/g, ' ').trim().slice(0, 100)
    if (!tab.rename(title, 'user')) return
    this.sendSessions()
    this.save()
    const id = tab.data.conversationId
    if (!id) return
    try {
      if (tab.process?.alive) await tab.process.control({ subtype: 'rename_session', title, source: 'host', session_id: id })
      else this.writeTitle(id, title, this.cwdOf(tab))
    } catch { this.writeTitle(id, title, this.cwdOf(tab)) }
  }

  private writeTitle(id: string, title: string, cwd = this.at.cwd): void {
    const path = transcriptPath(cwd, id)
    if (path) appendFileSync(path, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: id }) + '\n')
  }

  // --- Back to an earlier message --------------------------------------------

  private async rewindPreview(tab: Tab, uuid: string): Promise<void> {
    let code: RewindCode
    if (globalConfig()['fileCheckpointingEnabled'] === false) code = { state: 'off' }
    else try {
      const answer = await this.start(tab)!.control({ subtype: 'rewind_files', user_message_id: uuid, dry_run: true })
      const files: string[] = answer['filesChanged'] ?? answer['files_changed'] ?? []
      if (answer['canRewind'] === false) code = /no (file )?checkpoint|not found/i.test(answer['error'] ?? '') ? { state: 'noCheckpoint' } : { state: 'unavailable', ...(answer['error'] ? { detail: answer['error'] } : {}) }
      else code = files.length ? { state: 'ready', files: files.slice(0, 50), count: files.length, insertions: answer['insertions'] ?? 0, deletions: answer['deletions'] ?? 0 } : { state: 'none' }
    } catch (error) {
      code = /checkpoint/i.test(words(error)) ? { state: 'noCheckpoint' } : { state: 'unavailable', detail: words(error) }
    }
    this.send({ type: 'rewindPreview', sessionId: tab.id, uuid, code })
  }

  private async rewind(tab: Tab, message: Incoming<'rewind'>): Promise<void> {
    const { uuid } = message
    const outcome = (rest: { ok: boolean; conversation?: boolean; prefill?: string; files?: 'skipped' | 'restored' | 'failed'; reason?: RewindRefusal; detail?: string }) =>
      this.send({ type: 'rewindOutcome', sessionId: tab.id, uuid, ...rest })
    const process = this.start(tab)
    if (!process) return outcome({ ok: false, reason: 'noProcess' })
    let files: 'skipped' | 'restored' | 'failed' = 'skipped'
    if (message.files) {
      try {
        const answer = await process.control({ subtype: 'rewind_files', user_message_id: uuid, dry_run: false }, { timeout: 60_000 })
        if (answer['canRewind'] === false) throw new Error(answer['error'] ?? 'refused')
        files = 'restored'
      } catch (error) { return outcome({ ok: false, reason: 'code', files: 'failed', detail: words(error) }) }
    }
    if (!message.conversation) return outcome({ ok: true, conversation: false, files })
    try {
      const answer = await process.control({
        subtype: 'rewind_conversation', target_message_uuid: uuid, interrupt_if_running: true,
        ...(message.lastSeen ? { last_seen_user_message_uuid: message.lastSeen } : {}),
      }, { timeout: 60_000 })
      if (answer['ok'] === false || answer['success'] === false || answer['error']) throw new Error(answer['reason'] ?? answer['error'] ?? 'other')
      tab.queue = []
      this.sendQueue(tab)
      this.withdrawAll(tab)
      tab.text = tab.thinking = ''
      const fromSeq = tab.cutFrom(uuid)
      this.record(tab, { type: 'rewound', sessionId: tab.id, uuid, fromSeq })
      this.setStatus(tab, 'idle')
      const prefill = answer['prefillText']
      outcome({ ok: true, conversation: true, files, ...(typeof prefill === 'string' ? { prefill } : {}) })
      void this.refreshContext(tab)
    } catch (error) { outcome({ ok: false, files, reason: refusal(words(error)), detail: words(error) }) }
  }

  private async revertChanges(message: Incoming<'revertChanges'>): Promise<void> {
    await this.at.saveAll().catch(() => {})
    const files = message.files.slice(0, 500).map(({ path, edits }: { path: string; edits: FileEdit[] }) => {
      const full = resolve(this.cwdOf(this.tab(message.sessionId)), path)
      try {
        const current = existsSync(full) ? readFileSync(full, 'utf8') : null
        const result = message.restore ? bringBack(current, edits) : revert(current, edits)
        if (result.kind === 'changed') return { path, outcome: current === null ? ('missing' as const) : ('changed' as const) }
        if (result.kind === 'delete') rmSync(full, { force: true })
        else {
          const text = current?.includes('\r\n') ? result.text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n') : result.text
          if (text !== current) { mkdirSync(dirname(full), { recursive: true }); writeFileSync(full, text) }
        }
        return { path, outcome: message.restore ? ('restored' as const) : ('reverted' as const) }
      } catch (error) {
        this.at.log(`revert ${path}: ${words(error)}`)
        return { path, outcome: 'failed' as const }
      }
    })
    this.send({ type: 'changesReverted', sessionId: message.sessionId, id: message.id, files, ...(message.restore ? { restore: true } : {}) })
  }

  // --- A question on the side --------------------------------------------------

  private async aside(tab: Tab, message: Incoming<'sideQuestion'>): Promise<void> {
    const answer = (rest: Omit<Extract<ShellMessage, { type: 'sideAnswer' }>, 'type' | 'sessionId' | 'id'>) => this.send({ type: 'sideAnswer', sessionId: tab.id, id: message.id, ...rest })
    const process = this.start(tab)
    if (!process) return answer({ outcome: 'failed', reason: 'ended' })
    const request = randomUUID()
    this.asides.set(message.id, { tab, request })
    try {
      const response = await process.control(
        { subtype: 'side_question', question: message.question, history: message.history.map(({ question, response: said, notice }) => ({ question, response: said, fallback_notice: notice ?? null })) },
        {
          timeout: 660_000, id: request,
          progress: AsyncLocalStorage.bind((event) => this.send({ type: 'sideProgress', sessionId: tab.id, id: message.id, status: event['status'] ?? '', attempt: event['attempt'], maxRetries: event['max_retries'], delayMs: event['retry_delay_ms'], errorStatus: event['error_status'] })),
        },
      )
      const text = response['response'] ?? ''
      answer(text ? { outcome: 'answered', text, ...(response['fallback_notice'] ? { notice: response['fallback_notice'] } : {}) } : { outcome: 'empty' })
    } catch (error) {
      const why = words(error)
      if (/cancelled/i.test(why)) answer({ outcome: 'cancelled' })
      else answer({ outcome: 'failed', reason: why === 'timeout' ? 'timeout' : why === 'ended' ? 'ended' : 'refused', message: why })
    } finally { this.asides.delete(message.id) }
  }

  // --- The conversation in a terminal ------------------------------------------

  private toTerminal(tab: Tab): void {
    const refuse = (reason: 'noConversation' | 'busy' | 'notFound') => this.send({ type: 'terminalRefused', sessionId: tab.id, reason })
    const id = tab.data.conversationId
    if (!id || !transcriptPath(this.cwdOf(tab), id)) return refuse('noConversation')
    if (tab.status === 'running') return refuse('busy')
    if (!this.exe) return refuse('notFound')
    // One writer to a transcript: ours is gone before the terminal's comes up.
    this.drop(tab)
    tab.terminal = this.at.terminal({ name: tab.data.title, command: this.exe.command, args: [...this.exe.prefix, '--resume', id], cwd: this.cwdOf(tab), onClose: () => this.fromTerminal(tab) })
    tab.terminal.show()
    this.send({ type: 'terminal', sessionId: tab.id, state: 'here' })
  }

  private fromTerminal(tab: Tab): void {
    if (!tab.terminal) return
    const { terminal } = tab
    tab.terminal = undefined
    terminal.dispose()
    if (!this.tabs.includes(tab)) return
    tab.wipe()
    this.send({ type: 'sessionReset', sessionId: tab.id })
    this.replay(tab)
    this.sendTab(tab, 0)
    this.send({ type: 'terminal', sessionId: tab.id })
    this.nextInQueue(tab)
  }

  // --- Files -------------------------------------------------------------------

  private shown(path: string): string {
    const inside = relative(this.cwdOf(this.tab(this.active)), path)
    return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside.split(sep).join('/') : path
  }

  addPaths(paths: string[]): void {
    for (const raw of paths) {
      const path = process.platform === 'win32' ? raw.replace(/^\/(?=[A-Za-z]:)/, '') : raw
      try {
        const directory = statSync(path).isDirectory()
        this.send({ type: 'picked', kind: directory ? 'dir' : imageType(path) ? 'img' : 'file', value: this.shown(path) })
      } catch { /* nothing there */ }
    }
  }

  addSelection(selection: Omit<Extract<ShellMessage, { type: 'selection' }>, 'type' | 'path'> & { path: string }): void {
    this.send({ ...selection, type: 'selection', path: this.shown(selection.path) })
  }

  pressKey(command: Extract<ShellMessage, { type: 'panelKey' }>['command']): void {
    this.send({ type: 'panelKey', command })
  }

  private async locate(path: string): Promise<string | undefined> {
    const full = resolve(this.cwdOf(this.tab(this.active)), path.replace(/^~(?=$|[/\\])/, homedir()))
    if (existsSync(full)) return full
    if (isAbsolute(path)) return undefined
    const found = await this.at.findByName(path)
    return found.sort((a, b) => a.length - b.length)[0]
  }

  private picture(place: PicturePlace): string {
    if (place.kind === 'bytes') return place.data.startsWith('data:image/') ? place.data : ''
    if (place.kind === 'file') return imageData(resolve(this.cwdOf(this.tab(this.active)), place.path.replace(/^~(?=$|[/\\])/, homedir())))
    const tab = this.tab(place.sessionId)
    if (!tab) return ''
    if (place.kind === 'queued') {
      const image = tab.queue.find((one) => one.id === place.id)?.images[place.image]
      return image ? `data:${image.mediaType};base64,${image.data.replace(/^data:[^,]*,/, '')}` : ''
    }
    const path = transcriptPath(this.cwdOf(tab), tab.data.conversationId)
    const line = path ? readLines(path).find((one) => one.includes(`"uuid":"${place.uuid}"`)) : undefined
    if (!line) return ''
    try {
      const images = (JSON.parse(line).message.content as Json[]).filter((block) => block['type'] === 'image')
      const source = images[place.image]?.['source']
      return source?.type === 'base64' ? `data:${source.media_type};base64,${source.data}` : ''
    } catch { return '' }
  }

  private keep(name: string, data: string): string {
    const dir = join(tmpdir(), 'agent-panel', randomUUID())
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, basename(name).replace(/[^\p{L}\p{N}._ -]/gu, '_') || 'file')
    writeFileSync(path, Buffer.from(data.replace(/^data:[^,]*,/, ''), 'base64'), { mode: 0o600 })
    return path
  }

  private async openPicture({ id, place }: Incoming<'openPicture'>): Promise<void> {
    try {
      const path = place.kind === 'file' ? await this.locate(place.path) : undefined
      if (path) return await this.at.openFile(path, {})
      const data = this.picture(place)
      const type = /^data:image\/([a-z]+)/.exec(data)?.[1]
      if (type) return await this.at.openFile(this.keep(`picture.${type === 'jpeg' ? 'jpg' : type}`, data), {})
    } catch (error) { this.at.log(`picture: ${words(error)}`) }
    this.send({ type: 'pictureUnopened', id })
  }

  private workingSound: ChildProcess | undefined

  private playSound({ sound, volume, onlyIfAway, sessionId }: Incoming<'sound'>): void {
    const working = sound === 'working'
    const name = SOUND_FILES[sound]
    if (!(working || name) || (onlyIfAway && this.at.isWatched())) return
    const file = working ? join(this.at.editorSoundsDir ?? '', 'progress.mp3') : join(this.at.soundsDir, `${name}.wav`)
    if (working && !existsSync(file)) return this.at.log('sound: the editor has no progress sound')
    // Whatever sounds next speaks over nothing: the work it accompanied has ended or stopped.
    this.workingSound?.kill()
    const level = Math.max(0, Math.min(1, volume > 1 ? volume / 100 : volume))
    const [command, args] = process.platform === 'darwin' ? ['afplay', ['-v', String(level), file]]
      : process.platform === 'win32' ? ['powershell', ['-NoProfile', '-Command', `(New-Object Media.SoundPlayer '${file.replaceAll("'", "''")}').PlaySync()`]]
      : ['paplay', [`--volume=${Math.round(level * 65536)}`, file]]
    const player = spawn(command as string, args as string[], { stdio: 'ignore', windowsHide: true })
    player.on('error', (error) => this.at.log(`sound: ${error.message}`))
    this.workingSound = working ? player : undefined
    if (sessionId && !this.at.isWatched()) this.send({ type: 'calledAway', sessionId, sound })
  }

  // --- MCP and plugins ---------------------------------------------------------

  private async mcpList({ sessionId, ifRunning }: Incoming<'mcpList'>): Promise<void> {
    const tab = this.tab(sessionId)
    if (ifRunning && !tab?.process?.alive) return
    try {
      const { mcpServers = [] } = await this.ask({ subtype: 'mcp_status' }, 40_000, tab)
      this.sendProject({
        type: 'mcpServers',
        servers: mcpServers.map((server: Json) => {
          const config = server['config'] ?? {}
          return { name: server['name'] ?? '', status: server['status'] ?? '', scope: server['scope'] ?? '', transport: config.type ?? (config.url ? 'http' : 'stdio'), command: config.url ?? [config.command, ...(config.args ?? [])].filter(Boolean).join(' '), error: server['error'] ?? '' }
        }),
      })
    } catch (error) { this.send({ type: 'mcpActionResult', ok: false, message: words(error) }) }
  }

  private async mcpDo(sessionId: string, work: () => Promise<string>): Promise<void> {
    try {
      this.send({ type: 'mcpActionResult', ok: true, message: await work() })
    } catch (error) { this.send({ type: 'mcpActionResult', ok: false, message: words(error) }) }
    await this.mcpList({ type: 'mcpList', sessionId })
  }

  private async claude(args: string[], timeout = 120_000): Promise<string> {
    if (!this.exe) throw new Error('CLAUDE_NOT_FOUND')
    const { code, stdout, stderr } = await runClaude(this.exe, args, this.at.cwd, { timeout })
    if (code !== 0) throw new Error((stderr || stdout).trim() || `claude exited with ${code}`)
    return stdout.trim()
  }

  private async pluginList(): Promise<void> {
    try {
      const { installed = [], available = [] } = JSON.parse(await this.claude(['plugin', 'list', '--available', '--json']))
      this.sendProject({
        type: 'plugins',
        installed: installed.map((one: Json) => ({ id: one['id'], version: one['version'] ?? 'unknown', scope: one['scope'] ?? 'user', enabled: one['enabled'] !== false })),
        available: available.map((one: Json) => ({ id: one['pluginId'], name: one['name'] ?? one['pluginId'], description: one['description'] ?? '', marketplace: one['marketplaceName'] ?? '', installCount: one['installCount'] ?? 0 })),
      })
    } catch (error) { this.send({ type: 'pluginActionResult', ok: false, message: words(error) }) }
  }

  private async marketplaceList(): Promise<void> {
    try {
      const list: Json[] = JSON.parse(await this.claude(['plugin', 'marketplace', 'list', '--json']))
      this.sendProject({ type: 'marketplaces', marketplaces: list.map((one) => ({ name: one['name'], source: [one['source'], one['repo'] ?? one['url'] ?? one['path']].filter(Boolean).join(': ') })) })
    } catch (error) { this.send({ type: 'pluginActionResult', ok: false, message: words(error) }) }
  }

  private async pluginDo(args: string[], after: () => Promise<void>): Promise<void> {
    try {
      this.send({ type: 'pluginActionResult', ok: true, message: await this.claude(['plugin', ...args]) })
    } catch (error) { this.send({ type: 'pluginActionResult', ok: false, message: words(error) }) }
    await after()
    this.sendProject({ type: 'commandHints', hints: commandHints(this.at.cwd) })
  }

  private async improve(message: Incoming<'improvePrompt'>): Promise<void> {
    const answer = (rest: { text?: string; error?: string }) => this.send({ type: 'promptImproved', sessionId: message.sessionId, id: message.id, ...rest })
    if (!this.exe) return answer({ error: 'Claude Code executable not found.' })
    const args = ['-p', '--tools', '', '--model', 'opus', '--effort', 'low', '--system-prompt', SYSTEM_PROMPT, '--strict-mcp-config', '--no-session-persistence']
    const { code, stdout, stderr } = await runClaude(this.exe, args, this.at.cwd, { timeout: 60_000, input: improveBody(this.pref('improve', ''), message.draft, message.attachments, message.rejected ?? []) })
    answer(code === 0 && stdout.trim() ? { text: stdout.trim() } : { error: (stderr || stdout).trim().slice(0, 500) || 'The rewrite took too long.' })
  }

  private async search(message: Incoming<'search'>): Promise<void> {
    this.searchId = message.id
    const only = this.tab(message.sessionId)?.data.conversationId || undefined
    const found = await search(this.at.cwd, message, only, () => this.searchId !== message.id)
    if (!found) return
    const hits = message.scope === 'chat' ? found.hits.filter((hit) => hit.conversationId === only) : found.hits
    this.send({ type: 'searchResults', id: message.id, hits: hits.slice(0, MAX_HITS), terms: found.terms, counts: found.counts, total: hits.length })
  }

  private async deleteConversation(id: string): Promise<void> {
    const outcome = async () => {
      if (this.tabs.some((tab) => tab.data.conversationId === id)) return 'open' as const
      const path = transcriptPath(this.at.cwd, id)
      if (!path) return 'trashed' as const
      try { await this.at.trash(path); return 'trashed' as const } catch { return 'refused' as const }
    }
    this.send({ type: 'historyDeleted', id, outcome: await outcome() })
    this.sendHistory()
  }

  private sendHistory(): void {
    this.sendProject({ type: 'history', conversations: history(this.at.cwd, runConversations(this.at.cwd)), canDelete: true })
  }

  // --- What the panel asks for -------------------------------------------------

  async receive(message: WebviewMessage, reply?: (answer: Json) => void): Promise<void> {
    return this.asker.run(reply, () => this.take(message))
  }

  private async take(message: WebviewMessage): Promise<void> {
    try {
      this.each((feature) => feature.heard?.(message))
      for (const feature of this.features) {
        // Awaited only when there is something to wait for: an ordinary message is handled before this returns.
        const taken = feature.handle?.(message)
        if (taken instanceof Promise ? await taken : taken) return
      }
      await this.handle(message)
    } catch (error) {
      this.at.log(`${message.type}: ${String((error as Error)?.stack ?? error)}`)
    }
  }

  private async handle(message: WebviewMessage): Promise<void> {
    const tab = 'sessionId' in message && message.sessionId ? this.tab(message.sessionId) : undefined
    switch (message.type) {
      case 'ready': return this.attach(message.since ?? {})
      case 'prompt': {
        let target = tab
        if (!target) {
          target = this.newTab(message.sessionId)
          this.tabs.push(target)
          this.sendSessions()
        }
        return this.prompt(target, { ...message, id: message.id ?? randomUUID(), images: message.images ?? [] })
      }
      case 'queuePrompt': {
        if (!tab) return
        const queued: Prompt = { id: message.id, text: message.text, images: message.images ?? [], tokens: message.tokens, ...(message.quotes ? { quotes: message.quotes } : {}), ...(message.editor ? { editor: true } : {}) }
        const at = message.before ? tab.queue.findIndex((one) => one.id === message.before) : -1
        tab.queue.splice(at < 0 ? tab.queue.length : at, 0, queued)
        this.sendQueue(tab)
        return this.nextInQueue(tab)
      }
      case 'unqueuePrompt': {
        if (!tab) return
        tab.queue = tab.queue.filter((one) => one.id !== message.id)
        return this.sendQueue(tab)
      }
      case 'takeQueued': {
        const at = tab?.queue.findIndex((one) => one.id === message.id) ?? -1
        if (!tab || at < 0) return
        const [taken] = tab.queue.splice(at, 1)
        const before = tab.queue[at]?.id
        this.sendQueue(tab)
        return this.send({ type: 'queuedTaken', sessionId: tab.id, id: taken!.id, ...(before ? { before } : {}), text: taken!.text, tokens: taken!.tokens, ...(taken!.quotes ? { quotes: taken!.quotes } : {}) })
      }
      case 'reorderQueue': {
        if (!tab) return
        const place = (id: string) => { const at = message.ids.indexOf(id); return at < 0 ? Infinity : at }
        tab.queue.sort((a, b) => (place(a.id) < place(b.id) ? -1 : place(a.id) > place(b.id) ? 1 : 0))
        return this.sendQueue(tab)
      }
      case 'bash': {
        const { code, stdout, stderr } = await runShell(message.command, this.cwdOf(tab))
        if (tab) this.record(tab, { type: 'bashResult', sessionId: message.sessionId, id: message.id, exitCode: code, stdout, stderr })
        return
      }
      case 'sideQuestion': return tab && this.aside(tab, message)
      case 'sideQuestionCancel': {
        const aside = this.asides.get(message.id)
        return aside?.tab.process?.cancelControl(aside.request)
      }
      case 'rewindPreview': return tab && this.rewindPreview(tab, message.uuid)
      case 'rewind': return tab && this.rewind(tab, message)
      case 'revertChanges': return this.revertChanges(message)
      case 'stop': {
        if (!tab?.process?.alive) return tab && this.setStatus(tab, 'idle')
        try { await tab.process.control({ subtype: 'interrupt' }) } catch (error) {
          if (words(error) === 'timeout') this.fail(tab, "Claude didn't confirm the stop - the process may be stuck.")
        }
        return
      }
      case 'kill': {
        if (!tab) return
        this.drop(tab)
        this.record(tab, { type: 'processExited', sessionId: tab.id, exitCode: -1 })
        return this.setStatus(tab, 'idle')
      }
      case 'stopTask': await tab?.process?.control({ subtype: 'stop_task', task_id: message.taskId }); return

      case 'newSession': return this.openTab(message)
      case 'closeSession': return this.closeTab(message.sessionId)
      case 'reopenTab': return this.reopen(message)
      case 'panelTabClosed': return this.remember({ key: randomUUID(), kind: 'panel', title: message.title, closedAt: Date.now(), id: message.id })
      case 'renameSession': if (tab?.rename(message.title, 'heuristic')) { this.sendSessions(); this.save() } return
      case 'nameSession': return tab && this.nameSession(tab, message.title)
      case 'reorderGroups': return this.moveGroup(message)
      case 'reorderTabs': return this.moveTab(message)
      case 'tabShown': if (tab) { this.active = tab.id; this.save() } return
      case 'saveDraft': if (tab) { if (message.draft) tab.data.draft = message.draft; else delete tab.data.draft; this.save() } return
      case 'savePins': if (tab) { tab.data.pins = message.pins.slice(0, 50); this.save() } return

      case 'permissionDecision': return this.decidePermission(message)
      case 'planDecision': return tab && this.decidePlan(tab, message)
      case 'askAnswer': {
        const pending = this.card(tab, message.id, 'ask')
        if (tab && pending) return this.settle(tab, pending, { behavior: 'allow', updatedInput: { ...pending.input, answers: message.answers } }, 'answered')
        return tab && message.text.trim() ? this.prompt(tab, { id: randomUUID(), text: message.text, images: [] }) : undefined
      }
      case 'askDismiss': {
        const pending = this.card(tab, message.id, 'ask')
        return tab && pending && this.settle(tab, pending, { behavior: 'deny', message: ASK_DISMISSED }, 'dismissed')
      }

      case 'setModel': return tab && this.changeModel(tab, message.model)
      case 'setMode': return tab && this.changeMode(tab, message.mode)
      case 'setEffort': {
        if (!tab) return
        tab.data.effort = message.effort
        if (!this.asker.getStore()) this.setPref('lastEffort', message.effort)
        this.applyEffort(tab)
        this.send({ type: 'effort', sessionId: tab.id, effort: message.effort })
        this.sendNewTabDefaults()
        return this.save()
      }
      case 'setFastMode': {
        if (!tab) return
        tab.data.fastMode = message.on
        this.send({ type: 'fastMode', sessionId: tab.id, on: message.on })
        this.save()
        await tab.process?.control({ subtype: 'apply_flag_settings', settings: { fastMode: message.on } })
        return
      }
      case 'setDefaultModel': this.setPref('newTabModel', message.model); return this.sendNewTabDefaults()
      case 'setDefaultEffort': this.setPref('newTabEffort', message.effort); return this.sendNewTabDefaults()
      case 'setDefaultMode': this.setPref('mode', message.mode); return this.sendNewTabDefaults()
      case 'setComposerLayout': return this.setPref('composerLayout', message.layout)
      case 'setPasteCollapse': return this.setPref('pasteCollapse', message.lines)
      case 'setSendKey': return this.setPref('sendKey', message.key)
      case 'setCalmColors': this.setPref('calmVivid', message.vivid); return this.send({ type: 'calmColors', vivid: message.vivid })
      case 'setTheme': this.setPref('theme', message.theme); return this.sendAppearance()
      case 'setTextSize': this.setPref('textSize', message.size); return this.sendAppearance()
      case 'setFontFamily': this.setPref('fontFamily', message.font); return this.sendAppearance()
      case 'fontFamilies': return this.send({ type: 'fontFamilies', families: [] })
      case 'setRestoreTabs': this.setPref('restoreTabs', message.on); return this.send({ type: 'restoreTabs', on: message.on })
      case 'setShareEditor': this.setPref('shareEditor', message.on); return this.send({ type: 'shareEditor', on: message.on })
      case 'setSpellcheck': this.setPref('spellcheck', message.on); return this.send({ type: 'spellcheck', on: message.on })
      case 'setHiddenIndicators': this.setPref('hiddenIndicators', message.hidden); return this.send({ type: 'indicators', hidden: message.hidden })
      case 'setCustomModels': this.setPref('customModels', message.models); return this.send({ type: 'customModels', models: message.models })
      case 'setLanguage': this.setPref('language', message.language); return this.send({ type: 'locale', language: message.language, ideLanguage: this.at.language })
      case 'setImproveInstructions': return this.setPref('improve', message.text)
      case 'soundSettings': return this.setPref('sounds', { muted: message.muted, volumes: message.volumes })
      case 'setSettingSources': {
        if (!['', 'user', 'user,project'].includes(message.value)) return
        this.at.setState('workspace', 'settingSources', message.value)
        // A process reads its layers once, at the start, so the idle ones are let go and come up anew.
        for (const one of this.tabs) if (one.status === 'idle') this.drop(one)
        return this.sendSettingSources()
      }
      case 'askSettingSources': return this.sendSettingSources()
      case 'askClaudeConfig': return this.send({ type: 'claudeConfig', settings: [], error: 'unreadable' })

      case 'sound': return this.playSound(message)
      case 'refreshUsage': return this.refreshUsage()
      case 'history':
        if (!message.everywhere) return this.sendHistory()
        if (this.asker.getStore()) return
        return this.send({ type: 'history', everywhere: true, conversations: await elsewhere(this.at.cwd, runConversations) })
      case 'deleteConversation': return this.deleteConversation(message.id)
      case 'renameConversation': {
        const title = message.title.replace(/\s+/g, ' ').trim().slice(0, 100)
        const open = this.tabs.find((one) => one.data.conversationId === message.id)
        if (title) { if (open) await this.nameSession(open, title); else this.writeTitle(message.id, title) }
        return this.sendHistory()
      }
      case 'historyPage': {
        const of = tab?.data.conversationId || tab?.data.fork?.parent
        const path = of ? transcriptPath(this.cwdOf(tab), of) : undefined
        const found = path ? page(readLines(path), message.before) : { entries: [] }
        return this.send({ type: 'historyPage', sessionId: message.sessionId, ...found, ...(message.before ? { before: message.before } : {}) } as ShellMessage)
      }
      case 'agentTranscript':
        return this.send({ type: 'agentTranscript', sessionId: message.sessionId, agentId: message.agentId, ...agentTranscript(this.cwdOf(tab), tab?.data.conversationId ?? '', message.agentId) } as ShellMessage)
      case 'resumeSession': {
        let target = tab
        if (!target) {
          target = this.newTab(message.sessionId)
          this.tabs.push(target)
        }
        return this.resume(target, message)
      }
      case 'sessionInfo': {
        const id = tab?.data.conversationId
        return this.send({ type: 'sessionInfo', sessionId: message.sessionId, ...(id ? { conversationId: id, command: `claude --resume ${id}` } : {}) })
      }
      case 'toTerminal': return tab && this.toTerminal(tab)
      case 'showTerminal': return tab?.terminal?.show()
      case 'fromTerminal': return tab && this.fromTerminal(tab)
      case 'search': return this.search(message)
      case 'searchAi': return this.send({ type: 'searchResults', id: message.id, hits: [], terms: [], error: 'Not available in this version.' })
      case 'searchCancel': if (this.searchId === message.id) this.searchId = ''; return
      case 'improvePrompt': return this.improve(message)

      case 'login': return this.signIn('login')
      case 'logout': return this.signIn('logout')
      case 'checkAuth': this.find(); return this.checkAuth()
      case 'setExecutablePath': this.at.setClaudePath(message.path); this.find(); return this.checkAuth()

      case 'mcpList': return this.mcpList(message)
      case 'mcpReconnect': return this.mcpDo(message.sessionId, async () => { await this.ask({ subtype: 'mcp_reconnect', serverName: message.name }, 60_000, tab); return '' })
      case 'mcpAuthenticate': return this.mcpDo(message.sessionId, async () => {
        const { authUrl, callbackExpected } = await this.ask({ subtype: 'mcp_authenticate', serverName: message.name }, 60_000, tab)
        // A sign-in that comes back to this machine cannot be finished on another one.
        const away = this.asker.getStore() !== undefined
        if (authUrl && away && callbackExpected !== false) throw new Error('This server signs in through a browser on the computer: finish it at the desk.')
        if (authUrl) { if (!away) this.at.openExternal(authUrl); this.send({ type: 'mcpSignIn', name: message.name, url: authUrl }) }
        return ''
      })
      case 'mcpAdd': {
        // A command is taken apart the way a shell would, and kept behind `--`: its own flags are not claude's.
        const parts = message.transport && message.transport !== 'stdio' ? [message.command.trim()] : ['--', ...splitCommand(message.command)]
        return this.mcpDo(message.sessionId, () => this.claude(['mcp', 'add', ...(message.transport ? ['--transport', message.transport] : []), message.name, ...parts]))
      }
      case 'mcpRemove': return this.mcpDo(message.sessionId, () => this.claude(['mcp', 'remove', message.name]))
      case 'pluginList': return this.pluginList()
      case 'pluginInstall': return this.pluginDo(['install', message.plugin], () => this.pluginList())
      case 'pluginUninstall': return this.pluginDo(['uninstall', message.plugin], () => this.pluginList())
      case 'pluginEnable': return this.pluginDo(['enable', message.plugin], () => this.pluginList())
      case 'pluginDisable': return this.pluginDo(['disable', message.plugin], () => this.pluginList())
      case 'marketplaceList': return this.marketplaceList()
      case 'marketplaceAdd': return this.pluginDo(['marketplace', 'add', message.source], () => this.marketplaceList())
      case 'marketplaceRemove': return this.pluginDo(['marketplace', 'remove', message.name], () => this.marketplaceList())

      case 'pick': return this.addPaths(await this.at.pickFiles())
      case 'dropped': return this.addPaths(message.paths.slice(0, 50))
      case 'openFile': {
        const path = await this.locate(message.path)
        return path ? this.at.openFile(path, message) : this.send({ type: 'fileMissing', path: message.path })
      }
      case 'openExternal': if (/^(https?|mailto):/i.test(message.url)) this.at.openExternal(message.url); return
      case 'openKeymap': return this.at.openKeybindings()
      case 'openDevTools': return this.at.openDevTools()
      case 'previewImage': return this.send({ type: 'imagePreview', id: message.id, data: this.picture(message.place) })
      case 'openPicture': return this.openPicture(message)
      case 'saveImage': return this.at.saveImage(basename(message.name), Buffer.from(message.data.replace(/^data:[^,]*,/, ''), 'base64'))
      case 'savePastedFile': return this.send({ type: 'pastedFile', id: message.id, path: this.keep(message.name, message.data) })
      case 'clipboardRead': return this.send({ type: 'clipboard', id: message.id, text: await this.at.clipboardRead(), html: '', image: '' })
      case 'clipboardWrite': return this.at.clipboardWrite(message.text)
      case 'feedbackReport': return this.send({ type: 'feedbackLog', text: this.at.logText() })
      case 'trace': return this.at.log(`panel: ${message.message}`)
      // The rest belongs to features this host does not have (see webview/src/host.ts).
      default: return
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.each((feature) => feature.dispose?.())
    this.saveNow()
    clearInterval(this.loginTimer)
    clearTimeout(this.service?.timer)
    this.service?.process.kill()
    for (const tab of this.tabs) tab.process?.kill()
  }
}

const parseUuid = (line: string): string | undefined => {
  // The first "uuid" in a line may belong to something quoted inside it.
  try { return JSON.parse(line).uuid } catch { return undefined }
}

const lastMessage = (lines: string[]): string | undefined => {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (!/"type":"(user|assistant)"/.test(line) || (!parentOf(line) && i > 0 && !line.startsWith('{"parentUuid"'))) continue
    const event = (() => { try { return JSON.parse(line) as Json } catch { return {} as Json } })()
    if (event['uuid'] && !event['isSidechain'] && (event['type'] === 'user' || event['type'] === 'assistant')) return event['uuid']
  }
  return undefined
}

const refusal = (why: string): RewindRefusal => {
  if (/turn_running|prompt_pending|commands_queued|state_changed/.test(why)) return 'busy'
  if (/target_not_found/.test(why)) return 'gone'
  if (/stale_target|unseen_later_turn/.test(why)) return 'moved'
  if (/target_splits_tool_call/.test(why)) return 'midCall'
  if (/persist_failed/.test(why)) return 'notSaved'
  if (/unknown|unsupported/i.test(why)) return 'unsupported'
  if (why === 'ended') return 'ended'
  return 'other'
}

export const splitCommand = (text: string): string[] =>
  [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '')

const panelKeys = (): Extract<ShellMessage, { type: 'panelKeys' }>['keys'] => {
  const mac = process.platform === 'darwin'
  const word = (text: string) => ({ glyph: '' as const, text, side: '' })
  const mod = mac ? { glyph: 'command' as const, text: '', side: '' } : word('Ctrl')
  const option = mac ? { glyph: 'option' as const, text: '', side: '' } : word('Alt')
  return {
    openPanel: [[word('Ctrl'), option, word('C')]],
    newTab: [[mod, word('T')]],
    closeTab: [[mod, word('W')]],
    reopenTab: [mac ? [word('Shift'), mod, word('T')] : [mod, word('Shift'), word('T')]],
    nextTab: [mac ? [word('Shift'), mod, word(']')] : [mod, word('PageDown')]],
    previousTab: [mac ? [word('Shift'), mod, word('[')] : [mod, word('PageUp')]],
  }
}

export { projectDirs }
