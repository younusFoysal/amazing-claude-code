/**
 * The panel in the colours of the host's theme.
 *
 * VS Code gives a page its whole theme as `--vscode-*` properties and rewrites them in place when the theme changes.
 * Out of those the palette of tokens.css is made again: not copied role for role - a theme knows nothing of "the text
 * on a card in the menu" - but by what a step of that palette means (see tokens.css). A surface stands off the panel
 * by so much lightness, a text or a coloured word holds so much contrast against it. The theme says where the panel
 * starts and which way the colours lean; the steps stay, and with them everything that has to be read.
 *
 * A host that sets no such properties - the plugin, the phone, the harness - is not touched.
 */

import { hostPaints } from './host'

type Rgb = [number, number, number]
type Lab = [number, number, number]

/** `#rgb`, `#rrggbb(aa)`, `rgb()`/`rgba()` and bare channels, laid over `under` where see-through. */
export const parseColor = (text: string, under?: Rgb): Rgb | null => {
  const value = text.trim()
  let parts: number[]
  if (/^#[0-9a-f]+$/i.test(value)) {
    const hex = value.length <= 5 ? [...value.slice(1)].map((c) => c + c).join('') : value.slice(1)
    if (hex.length !== 6 && hex.length !== 8) return null
    parts = hex.match(/../g)!.map((two) => parseInt(two, 16))
    if (parts.length === 4) parts[3]! /= 255
  } else {
    const inside = /^rgba?\(([^)]*)\)$/i.exec(value)?.[1] ?? value
    if (!/^[\d.%\s,/]+$/.test(inside)) return null
    parts = inside.split(/[\s,/]+/).filter(Boolean).map((one) => (one.endsWith('%') ? parseFloat(one) / 100 : parseFloat(one)))
  }
  if (parts.length < 3 || parts.some(Number.isNaN)) return null
  const alpha = parts[3] ?? 1
  if (alpha < 1 && !under) return null
  return [0, 1, 2].map((at) => parts[at]! * alpha + (under?.[at] ?? 0) * (1 - alpha)) as Rgb
}

const linear = (c: number): number => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4)
const gamma = (c: number): number => 255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

const toLab = (rgb: Rgb): Lab => {
  const [r, g, b] = rgb.map(linear) as Rgb
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

const straight = ([L, a, b]: Lab): Rgb => {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
}

/** Paler rather than another colour, when the screen has no such colour. */
const fromLab = ([lightness, a, b]: Lab): Rgb => {
  const L = Math.min(1, Math.max(0, lightness))
  let rgb: Rgb = [0, 0, 0]
  for (let keep = 1; keep >= 0; keep -= 0.04) {
    rgb = straight([L, a * keep, b * keep])
    if (rgb.every((c) => c >= -0.0005 && c <= 1.0005)) break
  }
  return rgb.map((c) => Math.round(gamma(Math.min(1, Math.max(0, c))))) as Rgb
}

const luminance = (rgb: Rgb): number => {
  const [r, g, b] = rgb.map(linear) as Rgb
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export const contrast = (one: Rgb, other: Rgb): number => {
  const [low, high] = [luminance(one), luminance(other)].sort((x, y) => x - y) as [number, number]
  return (high + 0.05) / (low + 0.05)
}

/** The colour of this hue that stands off the background by this much - or by all there is. */
const atContrast = ([, a, b]: Lab, background: Rgb, wanted: number, dark: boolean): Rgb => {
  let near = toLab(background)[0]
  let far = dark ? 1 : 0
  for (let step = 0; step < 24; step++) {
    const middle = (near + far) / 2
    if (contrast(fromLab([middle, a, b]), background) < wanted) near = middle
    else far = middle
  }
  return fromLab([far, a, b])
}

const chroma = ([, a, b]: Lab): number => Math.hypot(a, b)
const turn = (one: Lab, other: Lab): number => {
  const angle = Math.abs(Math.atan2(one[2], one[1]) - Math.atan2(other[2], other[1]))
  return (Math.min(angle, 2 * Math.PI - angle) * 180) / Math.PI
}

/** Below this a colour is a grey: a theme with grey buttons has not named an accent by them. */
const COLOURED = 0.05
/** A theme's "red" may be its own red, but a refusal painted in its blue is no longer a refusal. */
const SAME_MEANING = 40

const pad = (n: number): string => String(n).padStart(2, '0')
const INK = Array.from({ length: 21 }, (_, at) => at + 1)
/** From here the ink is text rather than surface. */
const TEXT_FROM = 14
const BACKGROUND = 3

/** Each family of the palette, its steps, and where a theme keeps the like of it - the accent wherever it likes. */
const FAMILIES: { name: string; steps: string[]; from: string[]; free?: boolean }[] = [
  { name: 'moon', steps: ['1', '2', '3', '4'], from: ['button-background', 'focusBorder', 'textLink-foreground'], free: true },
  { name: 'aqua', steps: ['1', '2', '3', '4'], from: ['terminal-ansiCyan'] },
  { name: 'iris', steps: ['1', '2', '3'], from: ['terminal-ansiMagenta'] },
  { name: 'mint', steps: ['1', '2', '3', '4', '5'], from: ['terminal-ansiGreen'] },
  { name: 'sand', steps: ['1', '2', '3', '4'], from: ['terminal-ansiYellow'] },
  { name: 'copper', steps: ['1', '2'], from: [] },
  { name: 'rose', steps: ['1', '2', '3', '4', '5'], from: ['terminal-ansiRed'] },
]
/** Paints of one step, and the channels that go with a paint of the families. */
const SINGLES = ['--acc-c-orchid', '--acc-c-green']
const CHANNELS: Record<string, string> = {
  '--acc-ch-moon': '--acc-c-moon-2', '--acc-ch-aqua': '--acc-c-aqua-2', '--acc-ch-iris': '--acc-c-iris-2', '--acc-ch-mint': '--acc-c-mint-2',
  '--acc-ch-sand': '--acc-c-sand-2', '--acc-ch-rose': '--acc-c-rose-2', '--acc-ch-rose-4': '--acc-c-rose-4', '--acc-ch-copper': '--acc-c-copper-1',
  '--acc-ch-green': '--acc-c-green', '--acc-ch-orchid': '--acc-c-orchid',
}

/**
 * The palette for a theme: `ours` reads the panel's own (the one the theme's darkness calls for), `theirs` a colour
 * of the host's by its name. Nothing when the host has none.
 */
export const hostPalette = (ours: (name: string) => string, theirs: (name: string) => string): Record<string, string> | null => {
  const background = parseColor(theirs('sideBar-background')) ?? parseColor(theirs('editor-background'))
  const reference = parseColor(ours(`--acc-c-ink-${pad(BACKGROUND)}`))
  if (!background || !reference) return null
  const base = toLab(background)
  const was = toLab(reference)
  const dark = was[0] < 0.5
  // For the moment between a theme changing and the panel being told: light steps on a dark panel are neither.
  if (dark !== base[0] < 0.6) return null

  const text = parseColor(theirs('foreground'), background)
  const lean = text ? toLab(text) : base
  const out: Record<string, string> = {}
  const paint = (name: string, rgb: Rgb): void => {
    out[name] = `#${rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('')}`
  }

  for (const step of INK) {
    const name = `--acc-c-ink-${pad(step)}`
    const own = parseColor(ours(name))
    if (!own) continue
    if (step === BACKGROUND) paint(name, background)
    else if (step < TEXT_FROM) paint(name, fromLab([base[0] + toLab(own)[0] - was[0], base[1], base[2]]))
    else paint(name, atContrast(lean, background, contrast(own, reference), dark))
  }

  // The field one writes in is the theme's own, unless it is no field at all or too far from the panel to be read on.
  const input = parseColor(theirs('input-background'), background)
  if (input && contrast(input, background) > 1.03 && contrast(input, background) < 1.5) paint('--acc-input-bg', input)

  for (const { name, steps, from, free } of FAMILIES) {
    const middle = parseColor(ours(`--acc-c-${name}-2`))
    if (!middle) continue
    const usual = toLab(middle)
    const theme = from
      .map((one) => parseColor(theirs(one), background))
      .flatMap((rgb) => (rgb ? [toLab(rgb)] : []))
      .find((lab) => chroma(lab) >= COLOURED && (free || turn(lab, usual) <= SAME_MEANING))
    for (const step of steps) {
      const own = parseColor(ours(`--acc-c-${name}-${step}`))
      if (own) paint(`--acc-c-${name}-${step}`, atContrast(theme ?? toLab(own), background, contrast(own, reference), dark))
    }
  }

  for (const name of SINGLES) {
    const own = parseColor(ours(name))
    if (own) paint(name, atContrast(toLab(own), background, contrast(own, reference), dark))
  }
  for (const [name, of] of Object.entries(CHANNELS)) if (out[of]) out[name] = parseColor(out[of])!.join(' ')
  if (out['--acc-c-moon-1']) out['--acc-stream-3'] = out['--acc-c-moon-1']
  if (out['--acc-c-ink-17']) out['--acc-ch-mist'] = parseColor(out['--acc-c-ink-17'])!.join(' ')
  return out
}

/** Every colour of the host's that is looked at: the rest of its thousand may change as they like. */
const THEIRS = ['sideBar-background', 'input-background', 'editor-background', 'foreground', ...FAMILIES.flatMap(({ from }) => from)]

let sheet: HTMLStyleElement | null = null
let wanted = true
let drawn = ''

const repaint = (): void => {
  if (!sheet) return
  const root = document.documentElement
  const theirs = (name: string): string => root.style.getPropertyValue(`--vscode-${name}`)
  // The panel writes on the root too, some of it every frame (see --acc-voice-level), and none of that is a new theme.
  const now = JSON.stringify([wanted, root.getAttribute('data-acc-theme'), ...THEIRS.map(theirs)])
  if (now === drawn) return
  drawn = now
  // Off while it is read: what is needed is the palette of tokens.css, not the one made of it last time.
  sheet.textContent = ''
  if (!wanted) return
  const style = getComputedStyle(root)
  const palette = hostPalette((name) => style.getPropertyValue(name), theirs)
  // Past the light theme's own selector, which is as strong as two of these.
  if (palette) sheet.textContent = `:root:root:root{${Object.entries(palette).map(([name, value]) => `${name}:${value}`).join(';')}}`
}

/** From the first frame on, whenever the host repaints itself - the first time may well be after this runs. */
export const startHostTheme = (): void => {
  if (!hostPaints()) return
  sheet = document.head.appendChild(document.createElement('style'))
  repaint()
  new MutationObserver(repaint).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-acc-theme'] })
}

/** A person who chose the dark or the light theme by name wants that one, not the host's. */
export const followHostTheme = (on: boolean): void => {
  if (wanted === on) return
  wanted = on
  repaint()
}
