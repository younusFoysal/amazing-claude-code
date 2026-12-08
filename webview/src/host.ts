/**
 * What the host around the panel can do.
 *
 * The panel was written for one host, the JetBrains plugin, which answers every message in protocol.ts. A
 * second one - the VS Code extension in `vscode/` - answers most of them, and a button whose message nobody
 * answers is a screen that loads for ever. So a host that lacks something says so before the page starts,
 * and the panel leaves that door out. A host that says nothing has everything, which is why the plugin and
 * the harness need no change.
 */
export type HostFeature =
  | 'scenarios'
  | 'statistics'
  | 'accounts'
  | 'remote'
  | 'voice'
  | 'usageStats'
  | 'claudeConfig'
  | 'searchAi'
  | 'designLogin'
  /** The author's own doors: the feedback screen and its button, the heart, the advertisement. */
  | 'feedback'
  | 'thanks'
  | 'authorCard'

declare global {
  interface Window {
    /** The features this host does not answer for - set by the host before the page's own script runs. */
    __accLacks?: readonly string[]
    /** The host's browser copies and pastes by itself, so the bridge for JCEF on Linux must stay out of it. */
    __accNativeClipboard?: boolean
    /** The host puts its theme's colours on the page's root, for the panel to wear (see hostTheme.ts). */
    __accHostTheme?: boolean
  }
}

export const hostHas = (feature: HostFeature | (string & {})): boolean =>
  typeof window === 'undefined' || !window.__accLacks?.includes(feature)

export const clipboardIsNative = (): boolean => typeof window !== 'undefined' && window.__accNativeClipboard === true

export const hostPaints = (): boolean => typeof window !== 'undefined' && window.__accHostTheme === true

/**
 * A host with a name of its own, kept for one person: the opening screens greet them in it (see Greeting.tsx). The
 * plugin sets none and opens as it always has.
 */
export interface Brand {
  name: string
  person: string
}

declare global {
  interface Window {
    __accBrand?: Brand
  }
}

export const brand = (): Brand | null => (typeof window === 'undefined' ? null : window.__accBrand ?? null)
