import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as vscode from 'vscode'
import * as oniguruma from 'vscode-oniguruma'
import * as textmate from 'vscode-textmate'

/**
 * Code in the colours of the person's own theme: a page is given none of them, so the theme and the grammars are read
 * where the editor's extensions keep them.
 */

/** Per line, threes: where it starts, which of the colours (0 is the plain one), the style (1 italic, 2 bold). */
export interface Paint { colors: string[]; lines: number[][] }

type Rule = textmate.IRawTheme['settings'][number]
interface Theme { include?: string; tokenColors?: Rule[] | string; colors?: Record<string, string> }
interface Entry { path: string; id?: string; label?: string; uiTheme?: string }
interface Grammar { path: string; scopeName: string; language?: string; injectTo?: string[] }

const MOST_LINES = 20_000
const LONGEST = 2000

/** JSON as editors write it: with comments, and commas after the last. */
export const loose = (text: string): unknown => JSON.parse(text
  .replace(/^\uFEFF/, '')
  .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string?: string) => string ?? '')
  .replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_, string?: string) => string ?? ''))

const contributed = <T>(what: string): { folder: string; entry: T }[] => vscode.extensions.all.flatMap(({ extensionPath, packageJSON }) => {
  const list = packageJSON?.contributes?.[what]
  return Array.isArray(list) ? list.map((entry: T) => ({ folder: extensionPath, entry })) : []
})

export class Painter {
  private registry: Promise<textmate.Registry> | undefined
  private themed = ''

  constructor(private readonly wasm: string) {}

  private async start(): Promise<textmate.Registry> {
    await oniguruma.loadWASM(new Uint8Array(await readFile(this.wasm)).buffer)
    const grammars = contributed<Grammar>('grammars')
    return new textmate.Registry({
      onigLib: Promise.resolve({ createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns), createOnigString: (text) => new oniguruma.OnigString(text) }),
      loadGrammar: async (scope) => {
        const found = grammars.find(({ entry }) => entry.scopeName === scope)
        if (!found) return null
        const path = join(found.folder, found.entry.path)
        return textmate.parseRawGrammar(await readFile(path, 'utf8'), path)
      },
      getInjections: (scope) => grammars.filter(({ entry }) => entry.injectTo?.includes(scope)).map(({ entry }) => entry.scopeName),
    })
  }

  private async theme(): Promise<{ settings: Rule[] }> {
    const read = async (path: string, depth = 0): Promise<Rule[]> => {
      const { include, tokenColors, colors } = loose(await readFile(path, 'utf8')) as Theme
      const under = include && depth < 5 ? await read(join(dirname(path), include), depth + 1) : []
      const plain = colors?.['editor.foreground']
      return [...under, ...(plain ? [{ settings: { foreground: plain } }] : []), ...(Array.isArray(tokenColors) ? tokenColors : [])]
    }
    const { kind } = vscode.window.activeColorTheme
    const dark = kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast
    const bench = vscode.workspace.getConfiguration('workbench')
    const bySystem = vscode.workspace.getConfiguration('window').get('autoDetectColorScheme', false)
    const name = bench.get<string>(bySystem ? (dark ? 'preferredDarkColorTheme' : 'preferredLightColorTheme') : 'colorTheme', '')
    const themes = contributed<Entry>('themes')
    const found = themes.find(({ entry }) => entry.id === name || entry.label === name) ?? themes.find(({ entry }) => entry.id === (dark ? 'Default Dark+' : 'Default Light+'))
    if (!found) return { settings: [] }
    const own = vscode.workspace.getConfiguration('editor').get<{ textMateRules?: Rule[] }>('tokenColorCustomizations')
    return { settings: [...await read(join(found.folder, found.entry.path)), ...(own?.textMateRules ?? [])] }
  }

  /** Nothing when the language or the theme is not one that can be read: the text is plain then. */
  async paint(language: string, lines: string[], gone: () => boolean): Promise<Paint | undefined> {
    const scope = contributed<Grammar>('grammars').find(({ entry }) => entry.language === language)?.entry.scopeName
    if (!scope || lines.length > MOST_LINES) return undefined
    const registry = await (this.registry ??= this.start())
    const theme = await this.theme()
    const key = JSON.stringify(theme)
    if (key !== this.themed) { registry.setTheme(theme); this.themed = key }
    const grammar = await registry.loadGrammar(scope)
    if (!grammar) return undefined
    const colors = registry.getColorMap()
    const painted: number[][] = []
    let state: textmate.StateStack = textmate.INITIAL
    for (const [at, line] of lines.entries()) {
      // Thousands of lines at a stretch would hold up everything else of the extension.
      if (at % 200 === 199) { await new Promise((done) => setImmediate(done)); if (gone()) return undefined }
      if (line.length > LONGEST) { painted.push([]); continue }
      const { tokens, ruleStack } = grammar.tokenizeLine2(line, state, 500)
      state = ruleStack
      const row: number[] = []
      for (let token = 0; token < tokens.length; token += 2) {
        const meta = tokens[token + 1]!
        const color = (meta >>> 15) & 0x1ff
        row.push(tokens[token]!, color <= 1 ? 0 : color, (meta >>> 11) & 3)
      }
      painted.push(row)
    }
    return { colors, lines: painted }
  }
}
