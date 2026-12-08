/** A launch argument may be read by cmd.exe on its way, so it is one line and holds no quotes. */
export const oneLine = (text: string): string => text.replace(/["\r\n]/g, ' ').replace(/\s+/g, ' ').trim()

export const BRIEFING = oneLine(`
  This conversation runs inside a chat panel of VS Code. A person is sitting in front of it, watching the answer
  as it is written, and can press a button on the spot - this is not a headless script, whatever the launch mode
  may look like from inside. The panel manages MCP servers itself: its header menu has an MCP screen that lists
  every server with its status and error, offers a sign-in button for the servers that need authentication, and
  can reconnect, add and remove them. You may also be told that this session is non-interactive and that servers
  can only be signed in to from an interactive one; that is written for unattended scripts and is wrong here.
  When asked how to sign in to an MCP server, point to the sign-in button on the MCP screen of the panel menu.
`)

/** What a tab that continues the main thread of a scenario run is told: its whole transcript says otherwise. */
export const AFTER_SCENARIO_HEAD = oneLine(`
  The conversation above is a scenario run that has finished, and in it you were the main thread: you handed cards
  out to other sessions, judged what came back, and answered in JSON because every message asked you to. That run is
  over, and your part in it is over with it. There are no more cards to hand out and nothing here is answered in JSON
  any more. From now on you are an ordinary assistant in this project, talking to the person who opened this tab and
  reading everything above as your own memory of what was done. Use the tools as you would anywhere else. The rule
  that the main thread never writes to disk belonged to the run, not to you: if the person asks you to change a file,
  change it.
`)

export interface Launch {
  model: string
  effort: string
  mode: string
  settingSources: string
  bypassAllowed: boolean
  /** Instead of what a tab of the panel is told. */
  briefing?: string
  resume?: string
  fork?: { parent: string; at?: string }
}

export const launchArgs = (launch: Launch): string[] => [
  '--print', '--verbose', '--output-format', 'stream-json', '--input-format', 'stream-json',
  '--include-partial-messages', '--permission-prompt-tool', 'stdio',
  '--append-system-prompt', oneLine(launch.briefing ?? BRIEFING),
  ...(launch.model && launch.model !== 'default' ? ['--model', launch.model] : []),
  ...(launch.effort && !['auto', 'ultracode'].includes(launch.effort) ? ['--effort', launch.effort] : []),
  '--permission-mode', cliMode(launch.mode),
  ...(launch.bypassAllowed ? ['--allow-dangerously-skip-permissions'] : []),
  ...(launch.settingSources ? ['--setting-sources', launch.settingSources] : []),
  ...(launch.fork
    ? ['--resume', launch.fork.parent, '--fork-session', ...(launch.fork.at ? ['--resume-session-at', launch.fork.at] : [])]
    : launch.resume ? ['--resume', launch.resume] : []),
]

/** The panel calls it manual; `default` is the name every CLI accepts for the same mode. */
export const cliMode = (mode: string): string => (mode === 'manual' || !mode ? 'default' : mode)
export const panelMode = (mode: string): string => (mode === 'default' || !mode ? 'manual' : mode)
