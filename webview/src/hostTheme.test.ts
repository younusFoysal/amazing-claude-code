import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contrast, hostPalette, parseColor } from './hostTheme'

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8')
const read = (block: string) => Object.fromEntries([...block.matchAll(/(--acc-c-[\w-]+|--acc-ch-[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!]))
const cut = css.indexOf(":root[data-acc-theme='light']")
const dark = read(css.slice(0, cut))
const light = { ...dark, ...read(css.slice(cut)) }

const THEMES: [string, Record<string, string>, Record<string, string>][] = [
  ['GitHub Dark', dark, { 'sideBar-background': '#010409', foreground: '#e6edf3', 'button-background': '#238636', 'terminal-ansiRed': '#ff7b72' }],
  ['Dark Modern', dark, { 'sideBar-background': '#181818', foreground: '#cccccc', 'button-background': '#0078d4' }],
  ['Monokai', dark, { 'sideBar-background': '#1e1f1c', foreground: '#f8f8f2', 'button-background': '#75715e' }],
  ['Solarized Dark', dark, { 'sideBar-background': '#00212b', foreground: '#839496', 'button-background': '#2aa19899' }],
  ['Nord', dark, { 'sideBar-background': '#2e3440', foreground: '#d8dee9', 'button-background': '#88c0d0ee' }],
  ['Solarized Light', light, { 'sideBar-background': '#eee8d5', foreground: '#586e75', 'button-background': '#ac9d57' }],
  ['Light Modern', light, { 'sideBar-background': '#f8f8f8', foreground: '#3b3b3b', 'button-background': '#005fb8' }],
]

describe.each(THEMES)('%s', (_name, own, theme) => {
  const palette = hostPalette((name) => own[name] ?? '', (name) => theme[name] ?? '')!
  const background = parseColor(theme['sideBar-background']!)!

  it('stands on the theme\'s own background', () => {
    expect(palette['--acc-c-ink-03']).toBe(theme['sideBar-background'])
  })

  it('reads as well as the panel\'s own theme', () => {
    const reference = parseColor(own['--acc-c-ink-03']!)!
    for (const name of Object.keys(palette).filter((one) => /-c-(ink-(1[4-9]|2\d)|moon|aqua|iris|mint|sand|copper|rose|orchid|green)/.test(one))) {
      const ours = contrast(parseColor(own[name]!)!, reference)
      expect([name, contrast(parseColor(palette[name]!)!, background) > ours * 0.96]).toEqual([name, true])
    }
  })
})

describe('the host theme', () => {
  it('is nothing in a host that has none, or before the panel knows how dark it is', () => {
    expect(hostPalette((name) => dark[name] ?? '', () => '')).toBeNull()
    expect(hostPalette((name) => dark[name] ?? '', (name) => (name === 'sideBar-background' ? '#ffffff' : ''))).toBeNull()
  })

  it('reads the colours themes are written in', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255])
    expect(parseColor('rgba(0, 0, 0, 0.5)', [100, 100, 100])).toEqual([50, 50, 50])
    expect(parseColor('#00000080')).toBeNull()
    expect(parseColor('transparent')).toBeNull()
  })
})
