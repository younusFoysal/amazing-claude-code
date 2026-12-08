# Foysal's Assistant

> **This is an independent modified version (an unofficial fork) of
> [Amazing Claude Code GUI](https://github.com/crmapache/amazing-claude-code), not the original.** It is not made,
> maintained or endorsed by the original author, Maksim Zolotoi, nor by Anthropic or Microsoft. Claude and Claude Code
> are trademarks of Anthropic.

The chat panel of that JetBrains plugin, running in VS Code: conversations in tabs, forks, diffs with undo, plans,
questions, permissions, rewind, history, search, MCP servers and plugins, scenarios, voice input, statistics and access
from your phone. It drives the Claude Code CLI installed on your
machine, on your own sign-in.

## Needs

- VS Code 1.106 or newer, with a folder open
- [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) (`claude`). If it is not found, set `agentPanel.claudePath`.

## Install

```
pnpm install
pnpm --filter agent-panel run package
code --install-extension vscode/agent-panel.vsix
```

Open it with `Ctrl+Alt+C` or **Foysal's Assistant: Open Panel**. It stands in the secondary side bar and can be dragged elsewhere.

## Voice

Needs a [Deepgram](https://deepgram.com) key of your own, entered on the Voice screen. `Cmd+Shift+Space` (`Ctrl` elsewhere)
starts and ends a dictation, `Esc` throws it away.

## From your phone

Off until you turn it on, on the Remote access screen. Each project is paired on its own. What passes is encrypted end to
end; the relay it passes through is by default the original author's, and the screen lets you name another. A phone cannot
start a conversation with permission checks off, and cannot add or remove an MCP server.

## Where it talks to

The CLI talks to Anthropic, and `gh`, if you have it, is asked for the pull request of the branch. Voice input sends what
you say to Deepgram, and phone access goes through the relay; neither happens until you set it up.

## Not in this version

Several accounts, and the anonymous usage statistics of the original.

## License

Elastic License 2.0 (the LICENSE file), as the original.
