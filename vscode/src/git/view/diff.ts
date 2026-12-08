import './diff.css'
import { compare, scopeOf, type Comparison, type Span } from '../compare'
import type { About, FromDiff, Looks, ToDiff } from '../messages'
import type { Paint } from '../paint'
import { el, svg, tool } from './dom'

/**
 * A file's difference as JetBrains draws it: neither side is stretched to match the other. Each scrolls at its own pace so
 * that what answers what stays abreast, and a band between them joins the two ends of every change.
 */

declare const acquireVsCodeApi: () => { postMessage(message: FromDiff): void }
const host = acquireVsCodeApi()
const send = (message: FromDiff): void => host.postMessage(message)

type Side = 'left' | 'right'
interface Fold { key: number; hidden: number; names: string }
interface Row { side: Side; line: number; /** Its number on the other side, where the two share a row. */ other?: number; block?: number; fold?: Fold }
/** A stretch of rows: from where to where in either lane, and from where in the joint height they both scroll by. */
interface Part { top: number; high: number; from: [number, number]; to: [number, number]; block?: number; fold?: Fold }
interface Lane { root: HTMLElement; code: HTMLElement; sheet: HTMLElement; numbers: HTMLElement; rows: Row[]; drawn: Map<number, [HTMLElement, HTMLElement]>; at: number }

const CONTEXT = 4
/** Fewer rows than this are all drawn at once, so that searching the page finds everything in it. */
const ALL = 1500
const BEYOND = 60

let about: About = { name: '', path: '', from: '', kind: 'M', head: '', at: 0, of: 0 }
let looks: Looks = { split: true, fold: true, loose: false }
let id = 0
let text: Record<Side, string[]> = { left: [], right: [] }
let paint: Partial<Record<Side, Paint>> = {}
let found: Comparison = compare([], [])
let parts: Part[] = []
let height = 0
let lane: Lane[] = []
let current = 0
let line = 20
let tabSize = 4
let note = ''
let ticked: 'all' | 'some' | 'none' | undefined
/** Which of the changes are to be committed, where that can be chosen. */
let included: boolean[] | undefined
const opened = new Set<number>()

// --- The page -------------------------------------------------------------------

const count = el('span', { class: 'count' })
const place = el('span', { class: 'place' })
const before = tool('back', 'Previous file', () => send({ type: 'step', by: -1 }))
const after = tool('next', 'Next file', () => send({ type: 'step', by: 1 }))
const toggle = (name: string, title: string, change: () => void): HTMLButtonElement => tool(name, title, () => { change(); send({ type: 'looks', looks }); rebuild() }, 'toggle')
const folds = toggle('fold', 'Hide what has not changed', () => { looks = { ...looks, fold: !looks.fold }; opened.clear() })
const spaces = toggle('space', 'Ignore spaces', () => { looks = { ...looks, loose: !looks.loose } })
const both = toggle('split', 'Side by side', () => { looks = { ...looks, split: true } })
const single = toggle('unified', 'One under the other', () => { looks = { ...looks, split: false } })
const bar = el('div', { class: 'bar' },
  tool('up', 'Previous difference (Shift+F7)', () => go(-1), 'green'), tool('down', 'Next difference (F7)', () => go(1), 'green'),
  el('span', { class: 'mark' }), tool('edit', 'Open the file here (F4)', () => edit(), 'green'),
  el('span', { class: 'mark' }), before, place, after,
  el('span', { class: 'mark' }), folds, spaces,
  el('span', { class: 'space' }), count, el('span', { class: 'pair' }, both, single))
const head = el('div', { class: 'head' })
const tick = el('input', { type: 'checkbox', 'aria-label': 'Include this file in the commit', onchange: () => send({ type: 'tick', on: tick.checked }) })
const tickLabel = el('label', { class: 'tick', title: 'Include this file in the commit' }, tick)
const stage = el('div', { class: 'stage' })
const room = el('div')
const scroll = el('div', { class: 'scroll', tabindex: '0', role: 'region', 'aria-label': 'Difference' }, stage, room)
const stripes = el('div', { class: 'stripes' })
const empty = el('div', { class: 'empty' })
document.body.append(bar, head, el('div', { class: 'body' }, scroll, stripes, empty))

const NS = 'http://www.w3.org/2000/svg'
const shape = (tag: string, props: Record<string, string | number>): SVGElement => {
  const node = document.createElementNS(NS, tag)
  for (const [name, value] of Object.entries(props)) node.setAttribute(name, String(value))
  return node
}
const ribbon = shape('svg', { class: 'ribbon', 'aria-hidden': 'true' })
const middle = el('div', { class: 'middle' }, ribbon)
/** One wave for every fold to be drawn with. */
const waves = shape('svg', { class: 'waves', width: 0, height: 0 })
const pattern = shape('pattern', { id: 'wave', width: 16, height: 8, patternUnits: 'userSpaceOnUse' })
pattern.append(shape('path', { d: 'M0 4Q4 0 8 4T16 4', fill: 'none', stroke: 'currentColor', 'stroke-width': 1 }))
waves.append(pattern)
document.body.append(waves)
const wave = (): SVGElement => { const node = shape('svg', { class: 'wave' }); node.append(shape('rect', { width: '100%', height: 8, fill: 'url(#wave)' })); return node }

// --- Laying out -----------------------------------------------------------------

/** One column when a side has nothing in it: there is nothing to look across at. */
const isSplit = (): boolean => looks.split && text.left.length > 0 && text.right.length > 0

const build = (): void => {
  const { blocks } = found
  const split = isSplit()
  const rows: [Row[], Row[]] = split ? [[], []] : [[], []]
  const target = split ? rows : [rows[0], rows[0]] as const
  parts = []
  height = 0
  const part = (fill: () => void, extra: Partial<Part> = {}): void => {
    const from: [number, number] = [rows[0].length, rows[split ? 1 : 0].length]
    fill()
    const to: [number, number] = [rows[0].length, rows[split ? 1 : 0].length]
    const high = Math.max(to[0] - from[0], to[1] - from[1]) * line
    parts.push({ top: height, high, from, to, ...extra })
    height += high
  }
  const same = (l0: number, l1: number, shift: number): void => {
    if (l1 > l0) part(() => {
      for (let l = l0; l < l1; l++) {
        if (split) { target[0].push({ side: 'left', line: l }); target[1].push({ side: 'right', line: l + shift }) }
        else target[0].push({ side: 'right', line: l + shift, other: l })
      }
    })
  }
  const between = (l0: number, l1: number, shift: number, first: boolean, last: boolean): void => {
    const [from, to] = [first ? l0 : l0 + CONTEXT, last ? l1 : l1 - CONTEXT]
    if (!looks.fold || blocks.length === 0 || opened.has(l0) || to - from < 3) { same(l0, l1, shift); return }
    same(l0, from, shift)
    const fold: Fold = { key: l0, hidden: to - from, names: last ? '' : scopeOf(text.right, to + shift).slice(-2).join(' › ') }
    part(() => { target[0].push({ side: 'left', line: from, fold }); if (split) target[1].push({ side: 'right', line: from + shift, fold }) }, { fold })
    same(to, l1, shift)
  }
  let [l, r] = [0, 0]
  blocks.forEach((block, at) => {
    between(l, block.l0, r - l, at === 0, false)
    part(() => {
      for (let one = block.l0; one < block.l1; one++) target[0].push({ side: 'left', line: one, block: at })
      for (let one = block.r0; one < block.r1; one++) target[1].push({ side: 'right', line: one, block: at })
    }, { block: at })
    l = block.l1
    r = block.r1
  })
  between(l, text.left.length, r - l, blocks.length === 0, true)

  lane = (split ? ['left', 'right'] : ['only']).map((name, at) => {
    const sheet = el('div', { class: 'sheet' })
    const numbers = el('div', { class: 'sheet' })
    const code = el('div', { class: 'code' }, sheet)
    const gutter = el('div', { class: 'numbers' }, numbers)
    const root = el('div', { class: `lane ${name}` }, ...(name === 'left' ? [code, gutter] : [gutter, code]))
    const list = rows[at]!
    const widest = list.reduce((most, row) => (row.fold ? most : Math.max(most, width(text[row.side][row.line]!))), 0)
    sheet.style.width = `calc(${Math.min(widest, 5000)}ch + 60px)`
    sheet.style.height = numbers.style.height = `${list.length * line}px`
    if (split) for (const { from, to, block } of parts) {
      // Nothing on this side: a line across it, where what the other side has would go.
      if (block !== undefined && from[at] === to[at]) for (const one of [sheet, numbers]) {
        const edge = el('div', { class: `edge ${found.blocks[block]!.tone}` })
        edge.style.top = `${from[at]! * line - 1}px`
        one.append(edge)
      }
    }
    return { root, code, sheet, numbers, rows: list, drawn: new Map(), at: 0 }
  })
  for (const one of lane) one.code.addEventListener('scroll', () => { for (const other of lane) if (other !== one && other.code.scrollLeft !== one.code.scrollLeft) other.code.scrollLeft = one.code.scrollLeft })
  const digits = Math.max(3, String(Math.max(text.left.length, text.right.length)).length)
  document.body.style.setProperty('--digits', String(digits))
  stage.replaceChildren(...(split ? [lane[0]!.root, middle, lane[1]!.root] : [lane[0]!.root]))
  height += line * 2
  stripes.replaceChildren(...parts.filter(({ block }) => block !== undefined).map(({ top, high, block }) => {
    const mark = el('i', { class: found.blocks[block!]!.tone })
    mark.style.top = `${(top / height) * 100}%`
    mark.style.height = `max(3px, ${(high / height) * 100}%)`
    return mark
  }))
}

const width = (value: string): number => { let sum = 0; for (const letter of value) sum += letter === '\t' ? tabSize : letter > '⺀' ? 2 : 1; return sum }

// --- Drawing the rows ---------------------------------------------------------------

/** A line's letters: cut wherever the colour changes or a mark begins or ends. */
const written = (value: string, colors: Paint | undefined, at: number, spans: Span[]): Node[] => {
  const row = colors?.lines[at] ?? []
  const cuts = new Set([0, value.length])
  for (let one = 0; one < row.length; one += 3) cuts.add(Math.min(row[one]!, value.length))
  for (const { from, to } of spans) { cuts.add(from); cuts.add(to) }
  const points = [...cuts].sort((a, b) => a - b)
  let token = 0
  return points.slice(0, -1).map((from, one) => {
    const piece = value.slice(from, points[one + 1])
    while (token + 3 < row.length && row[token + 3]! <= from) token += 3
    const span = spans.find((each) => each.from <= from && from < each.to)
    const color = row[token + 1] ?? 0
    const style = row[token + 2] ?? 0
    if (!span && !color && !style) return document.createTextNode(piece)
    const node = el('span', { class: span ? `word ${span.tone}` : undefined }, piece)
    if (color) node.style.color = colors!.colors[color] ?? ''
    if (style & 1) node.style.fontStyle = 'italic'
    if (style & 2) node.style.fontWeight = 'bold'
    return node
  })
}

const rowOf = (one: Lane, at: number): [HTMLElement, HTMLElement] => {
  const { side, line: number, other, block, fold } = one.rows[at]!
  const top = `${at * line}px`
  if (fold) {
    const open = (): void => { opened.add(fold.key); keepingPlace(build) }
    const node = el('button', { class: 'fold', title: `Show ${fold.hidden} unchanged lines`, onclick: open },
      ...(one === lane[0] || isSplit() ? [el('span', { class: 'names' }, fold.names || `${fold.hidden} lines`)] : []), wave())
    const gutter = el('div', { class: 'fold' }, wave())
    node.style.top = gutter.style.top = top
    return [node, gutter]
  }
  const marks = found[side]
  const own = block === undefined ? undefined : found.blocks[block]!
  // One under the other, it is the side that tells what was and what is.
  const tone = !own ? '' : !isSplit() ? (side === 'left' ? 'del' : 'add') : marks.whole.has(number) ? (side === 'left' ? 'del' : 'add') : own.tone
  const edges = `${one.rows[at - 1]?.block !== block ? ' first' : ''}${one.rows[at + 1]?.block !== block ? ' last' : ''}`
  const kind = own ? ` ${tone}${edges}` : ''
  const node = el('div', { class: `row${kind}`, 'data-line': side === 'right' ? number : undefined }, ...written(text[side][number]!, paint[side], number, own ? marks.spans.get(number) ?? [] : []))
  const shown = isSplit() ? [el('span', {}, String(number + 1))]
    : [el('span', {}, side === 'left' ? String(number + 1) : other === undefined ? '' : String(other + 1)), el('span', {}, side === 'right' ? String(number + 1) : '')]
  const gutter = el('div', { class: `row${kind}` }, ...shown)
  node.style.top = gutter.style.top = top
  if (own && !isSplit() && one.rows[at - 1]?.block !== block) { const [button, box] = [putBack(block!), boxOf(block!)]; if (button) gutter.append(button); if (box) gutter.append(box) }
  return [node, gutter]
}

const drawRows = (one: Lane): void => {
  const all = one.rows.length <= ALL
  const from = all ? 0 : Math.max(0, Math.floor(one.at / line) - BEYOND)
  const to = all ? one.rows.length : Math.min(one.rows.length, Math.ceil((one.at + stage.clientHeight) / line) + BEYOND)
  for (const [at, nodes] of one.drawn) if (at < from || at >= to) { for (const node of nodes) node.remove(); one.drawn.delete(at) }
  const sheets: [DocumentFragment, DocumentFragment] = [document.createDocumentFragment(), document.createDocumentFragment()]
  for (let at = from; at < to; at++) {
    if (one.drawn.has(at)) continue
    const nodes = rowOf(one, at)
    one.drawn.set(at, nodes)
    sheets[0].append(nodes[0])
    sheets[1].append(nodes[1])
  }
  one.sheet.append(sheets[0])
  one.numbers.append(sheets[1])
}

const putBack = (block: number): HTMLElement | undefined => {
  if (text.left.length === 0 || text.right.length === 0 || looks.loose) return undefined
  const { l0, l1, r0, r1 } = found.blocks[block]!
  return el('button', { class: 'putBack', title: 'Put this back as it was in the last commit', 'aria-label': 'Put this back', onclick: () => send({ type: 'putBack', id, l0, l1, r0, r1 }) }, svg('putBack'))
}

const boxOf = (block: number): HTMLElement | undefined => {
  if (!included || looks.loose || included.length !== found.blocks.length) return undefined
  const box = el('input', { type: 'checkbox', class: 'box', title: 'Include this change in the commit', 'aria-label': 'Include this change in the commit', 'data-block': block, onchange: () => send({ type: 'part', id, block, on: box.checked }) })
  box.checked = included[block]!
  return box
}

const redraw = (): void => {
  for (const one of lane) { for (const nodes of one.drawn.values()) for (const node of nodes) node.remove(); one.drawn.clear() }
  clear()
  frame()
}

// --- Scrolling --------------------------------------------------------------------

/** Where the lanes stand when the page is scrolled that far. The point they are held together at goes from the top of the window down to its foot as the page does. */
const stand = (top: number): [number, number] => {
  const view = scroll.clientHeight
  const most = height - view
  if (most <= 0) return [0, 0]
  const joint = (Math.min(top, most) / most) * height
  let [low, high] = [0, parts.length - 1]
  while (low < high) { const mid = (low + high + 1) >> 1; if (parts[mid]!.top <= joint) low = mid; else high = mid - 1 }
  const one = parts[low]
  if (!one) return [0, 0]
  const past = joint - one.top
  return [0, 1].map((side) => {
    const [from, to] = [one.from[side]! * line, one.to[side]! * line]
    const inside = past >= one.high ? to - from + (past - one.high) : (past / one.high) * (to - from)
    return Math.max(0, Math.round(from + inside - (joint - top)))
  }) as [number, number]
}

const buttons = new Map<number, [HTMLElement | undefined, HTMLElement | undefined]>()

const frame = (): void => {
  const at = stand(scroll.scrollTop)
  lane.forEach((one, side) => {
    one.at = at[side]!
    one.sheet.style.transform = one.numbers.style.transform = `translateY(${-one.at}px)`
    drawRows(one)
  })
  if (lane.length === 2) drawRibbon(at)
}

const drawRibbon = (at: [number, number]): void => {
  const view = stage.clientHeight
  const wide = middle.clientWidth
  const shapes: SVGElement[] = []
  const seen = new Set<number>()
  for (const { from, to, block, fold } of parts) {
    if (block === undefined && !fold) continue
    const [a0, b0, a1, b1] = [from[0] * line - at[0], from[1] * line - at[1], to[0] * line - at[0], to[1] * line - at[1]]
    if (Math.max(a1, b1) < -line || Math.min(a0, b0) > view + line) continue
    const curve = (y: number, z: number): string => `M0 ${y}C${wide / 2} ${y} ${wide / 2} ${z} ${wide} ${z}`
    if (fold) { shapes.push(shape('path', { class: 'thread', d: curve(a0 + line / 2, b0 + line / 2) })); continue }
    const { tone } = found.blocks[block!]!
    // A side with nothing in it is still a line's width, the one drawn across it.
    const [a, b] = [a0 === a1 ? a0 - 1 : a0, b0 === b1 ? b0 - 1 : b0]
    const half = wide / 2
    shapes.push(shape('path', { class: tone, d: `M0 ${a}C${half} ${a} ${half} ${b} ${wide} ${b}V${b1}C${half} ${b1} ${half} ${a1} 0 ${a1}Z` }))
    shapes.push(shape('path', { class: `rim ${tone}`, d: curve(a + 0.5, b + 0.5) + curve(a1 - 0.5, b1 - 0.5) }))
    seen.add(block!)
    let pair = buttons.get(block!)
    if (!pair) { buttons.set(block!, pair = [putBack(block!), boxOf(block!)]); for (const one of pair) if (one) middle.append(one) }
    const [button, box] = pair
    if (button) button.style.transform = `translateY(${a0}px)`
    // Where something went there is no line to stand by, only the place between two.
    if (box) box.style.transform = `translateY(${Math.max(0, b0 === b1 ? b0 - 8 : b0 + (line - 15) / 2)}px)`
  }
  for (const [block, button] of buttons) if (!seen.has(block)) { for (const one of button) one?.remove(); buttons.delete(block) }
  ribbon.replaceChildren(...shapes)
}

const size = (): void => {
  stage.style.height = `${scroll.clientHeight}px`
  room.style.height = `${Math.max(0, height - scroll.clientHeight)}px`
  frame()
}

/** Far enough down for a row of a lane to stand a third of the way from the top. */
const scrollTo = (side: 0 | 1, row: number, down = scroll.clientHeight * 0.3): void => {
  let [low, high] = [0, Math.max(0, height - scroll.clientHeight)]
  for (let step = 0; step < 30; step++) { const mid = (low + high) / 2; if (row * line - stand(mid)[side] > down) low = mid; else high = mid }
  scroll.scrollTop = high
  frame()
}

const blockPart = (): Part | undefined => parts.find(({ block }) => block === current)
const toBlock = (): void => {
  const one = blockPart()
  if (!one) return
  const side = lane.length === 2 && one.from[1] === one.to[1] ? 0 : lane.length === 2 ? 1 : 0
  scrollTo(side, one.from[side])
  said()
}

/** Past the last one is the next file. */
const go = (by: 1 | -1): void => {
  const next = current + by
  if (next < 0 || next >= found.blocks.length) { if (about.at + by >= 0 && about.at + by < about.of) { fromEnd = by < 0; send({ type: 'step', by }) } return }
  current = next
  toBlock()
}
let fromEnd = false

/** The same line where it was, whatever else moved. */
const keepingPlace = (change: () => void): void => {
  const one = lane.at(-1)
  const at = one ? Math.floor(one.at / line) : 0
  const first = one?.rows.slice(at).find(({ fold }) => !fold)
  const off = one && first ? one.rows.indexOf(first) * line - one.at : 0
  const sideways = one?.code.scrollLeft ?? 0
  const gone = scroll.scrollTop
  clear()
  change()
  size()
  const fresh = lane.at(-1)
  const row = first && fresh ? fresh.rows.findIndex(({ side, line: number, fold }) => !fold && side === first.side && number === first.line) : -1
  if (row >= 0 && gone > 0) scrollTo((lane.length - 1) as 0 | 1, row, off)
  if (fresh) fresh.code.scrollLeft = sideways
  said()
}

const clear = (): void => { for (const pair of buttons.values()) for (const one of pair) one?.remove(); buttons.clear() }

// --- What is said around it -------------------------------------------------------

const said = (): void => {
  const n = found.blocks.length
  count.textContent = note ? '' : n === 0 ? 'No differences' : n === 1 ? '1 difference' : `${Math.min(current, n - 1) + 1} of ${n} differences`
  if (n > 0 && included?.length === n && !looks.loose) count.textContent += `, ${included.filter(Boolean).length} included`
  place.textContent = about.of > 0 && about.at >= 0 ? `${about.at + 1}/${about.of} files` : ''
  before.disabled = about.at <= 0
  after.disabled = about.at < 0 || about.at >= about.of - 1
  for (const [button, on] of [[folds, looks.fold], [spaces, looks.loose], [both, looks.split], [single, !looks.split]] as const) button.setAttribute('aria-pressed', String(on))
  tick.checked = ticked === 'all'
  tick.indeterminate = ticked === 'some'
  tickLabel.hidden = ticked === undefined
  const path = (value: string): HTMLElement => el('span', { class: 'path', title: value }, value)
  const now = el('span', { class: 'now' }, about.kind === 'D' ? 'Deleted' : about.kind === 'A' || about.kind === 'U' ? 'New file' : 'Current version')
  const old = [el('code', { title: 'The last commit' }, about.head), path(`${about.name}/${about.from || about.path}`)]
  const split = isSplit() && !note
  head.classList.toggle('two', split)
  head.replaceChildren(...(split
    ? [el('div', {}, ...old), el('div', {}, tickLabel, now, ...(about.from ? [path(about.path)] : []))]
    : [el('div', {}, tickLabel, path(`${about.name}/${about.path}`), now)]))
  const same = found.blocks.length === 0 && (text.left.length > 0 || text.right.length > 0)
  empty.replaceChildren(...(note ? [el('p', {}, note), ...(note.includes('text') ? [el('button', { class: 'open', onclick: () => send({ type: 'native' }) }, 'Open in the Editor')] : [])]
    : same ? [] : text.left.length + text.right.length === 0 ? [el('p', {}, 'The file is empty.')] : []))
  empty.hidden = empty.childElementCount === 0
  scroll.hidden = stripes.hidden = !empty.hidden
}

const rebuild = (): void => keepingPlace(() => { found = compare(text.left, text.right, looks.loose); current = Math.min(current, Math.max(0, found.blocks.length - 1)); build() })

/** The line to go on with: the one selected, or the change on show. */
const edit = (): void => {
  if (about.kind === 'D') return
  const picked = document.getSelection()?.anchorNode?.parentElement?.closest<HTMLElement>('[data-line]')?.dataset['line']
  send({ type: 'edit', line: picked ? Number(picked) : found.blocks[current]?.r0 ?? 0 })
}

// --- Keys and messages ----------------------------------------------------------------

scroll.addEventListener('scroll', () => requestAnimationFrame(frame), { passive: true })
new ResizeObserver(() => size()).observe(scroll)
// Dragging over the text of one side takes none of the other's.
stage.addEventListener('mousedown', (event) => { for (const one of lane) one.root.classList.toggle('still', !one.root.contains(event.target as Node)) })
stage.addEventListener('dblclick', (event) => {
  if (!(event.metaKey || event.ctrlKey) || about.kind === 'D') return
  const at = (event.target as HTMLElement).closest<HTMLElement>('[data-line]')?.dataset['line']
  if (at) send({ type: 'edit', line: Number(at) })
})
window.addEventListener('keydown', (event) => {
  if (event.key === 'F7') go(event.shiftKey ? -1 : 1)
  else if (event.key === 'F4') edit()
  else return
  event.preventDefault()
})

window.addEventListener('message', ({ data }: MessageEvent<ToDiff>) => {
  if (data.type === 'ticked') {
    const same = included?.length === data.blocks?.length
    ticked = data.on
    included = data.id === id ? data.blocks : undefined
    said()
    if (!same) redraw()
    else for (const box of document.querySelectorAll<HTMLInputElement>('[data-block]')) box.checked = included?.[Number(box.dataset['block'])] ?? false
    return
  }
  if (data.type === 'paint') {
    if (data.id !== id) return
    paint = data
    redraw()
    return
  }
  ({ about, looks } = data)
  tabSize = data.tabSize
  const letters = parseFloat(getComputedStyle(document.body).getPropertyValue('--vscode-editor-font-size')) || 13
  line = Math.round(data.lineHeight >= 8 ? data.lineHeight : letters * (data.lineHeight > 0 ? data.lineHeight : 1.6))
  document.body.style.setProperty('--row', `${line}px`)
  document.body.style.setProperty('--tab', String(tabSize))
  note = data.type === 'note' ? data.note : ''
  if (data.type === 'note') { text = { left: [], right: [] }; paint = {}; found = compare([], []); clear(); build(); said(); return }
  id = data.id
  // Painted as before until the new colours come, so that a letter typed does not make it all blink.
  const kept = !data.fresh && text.left.length === data.left.length && text.right.length === data.right.length
  text = { left: data.left, right: data.right }
  if (!kept) paint = {}
  if (!data.fresh) { rebuild(); return }
  opened.clear()
  included = undefined
  clear()
  found = compare(text.left, text.right, looks.loose)
  current = fromEnd ? Math.max(0, found.blocks.length - 1) : 0
  fromEnd = false
  build()
  said()
  size()
  scroll.scrollTop = 0
  toBlock()
})

send({ type: 'ready' })
