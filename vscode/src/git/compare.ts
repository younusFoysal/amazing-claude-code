/**
 * What differs between two texts, told the way JetBrains tells it: blocks of lines, and inside a changed block the words.
 * Nothing of the editor and nothing of the page in it.
 */

export type Tone = 'add' | 'del' | 'mod'
/** A stretch of one line, in characters. */
export interface Span { from: number; to: number; tone: Tone }
/** Lines [l0, l1) of the old text became lines [r0, r1) of the new one. */
export interface Block { l0: number; l1: number; r0: number; r1: number; tone: Tone }
export interface Marks { spans: Map<number, Span[]>; /** Lines with nothing at all to answer them on the other side. */ whole: Set<number> }
export interface Comparison { blocks: Block[]; left: Marks; right: Marks }

type Pair = [number, number]

export const linesOf = (text: string): string[] => (text === '' ? [] : text.replace(/^\uFEFF/, '').split(/\r\n|\n/))

// --- Matching -------------------------------------------------------------------

const MOST_STEPS = 1200

/** Myers: the shortest way from one to the other. Nothing when it is too long to look for. */
const shortest = (a: number[], a0: number, a1: number, b: number[], b0: number, b1: number): Pair[] => {
  const [n, m] = [a1 - a0, b1 - b0]
  const most = Math.min(n + m, MOST_STEPS)
  const trace: Int32Array[] = []
  let v = new Int32Array([0, 0, 0])
  for (let d = 0; d <= most; d++) {
    // v of step d covers the diagonals -d-1..d+1.
    const next = new Int32Array(2 * d + 5)
    const was = (k: number): number => v[k + d] ?? 0
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : k === -d || (k !== d && was(k - 1) < was(k + 1)) ? was(k + 1) : was(k - 1) + 1
      let y = x - k
      while (x < n && y < m && a[a0 + x] === b[b0 + y]) { x++; y++ }
      next[k + d + 1] = x
      if (x >= n && y >= m) {
        trace.push(next)
        const pairs: Pair[] = []
        let [px, py] = [n, m]
        for (let at = d; at >= 0; at--) {
          const key = px - py
          const before = at > 0 ? trace[at - 1]! : undefined
          const old = (one: number): number => before![one + at] ?? 0
          const down = at > 0 && (key === -at || (key !== at && old(key - 1) < old(key + 1)))
          const from = at === 0 ? 0 : down ? old(key + 1) : old(key - 1)
          const start = at === 0 ? 0 : down ? from : from + 1
          while (px > start) { px--; py--; pairs.push([a0 + px, b0 + py]) }
          if (at > 0) { if (down) py--; else px-- }
        }
        return pairs.reverse()
      }
    }
    trace.push(next)
    v = next
  }
  return []
}

/** The longest chain that rises on both sides; the pairs come in order of the left. */
const rising = (pairs: Pair[]): Pair[] => {
  const tails: number[] = []
  const before: number[] = []
  pairs.forEach(([, right], at) => {
    let [low, high] = [0, tails.length]
    while (low < high) { const mid = (low + high) >> 1; if (pairs[tails[mid]!]![1] < right) low = mid + 1; else high = mid }
    before[at] = low > 0 ? tails[low - 1]! : -1
    tails[low] = at
  })
  const chain: Pair[] = []
  for (let at = tails.at(-1) ?? -1; at >= 0; at = before[at]!) chain.push(pairs[at]!)
  return chain.reverse()
}

/** What is there once on either side holds the rest in place: a brace would match any other brace. */
export const match = (a: number[], b: number[], loosely?: (a0: number, a1: number, b0: number, b1: number) => Pair[] | undefined, weak?: Set<number>): Pair[] => {
  const pairs: Pair[] = []
  const between = (a0: number, a1: number, b0: number, b1: number): void => {
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) pairs.push([a0++, b0++])
    let tail = 0
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) { a1--; b1--; tail++ }
    if (a0 < a1 && b0 < b1) {
      const seen = new Map<number, { left: number; right: number; l: number; r: number }>()
      for (let at = a0; at < a1; at++) { const one = seen.get(a[at]!); if (one) one.l++; else seen.set(a[at]!, { left: at, right: -1, l: 1, r: 0 }) }
      for (let at = b0; at < b1; at++) { const one = seen.get(b[at]!); if (one) { one.r++; one.right = at } }
      const anchors = rising([...seen.values()].filter(({ l, r, left }) => l === 1 && r === 1 && !weak?.has(a[left]!)).map(({ left, right }): Pair => [left, right]))
      if (anchors.length === 0) { for (const pair of loosely?.(a0, a1, b0, b1) ?? shortest(a, a0, a1, b, b0, b1)) pairs.push(pair) }
      else {
        let [x, y] = [a0, b0]
        for (const [left, right] of anchors) {
          between(x, left, y, right)
          pairs.push([left, right])
          x = left + 1
          y = right + 1
        }
        between(x, a1, y, b1)
      }
    }
    for (let at = 0; at < tail; at++) pairs.push([a1 + at, b1 + at])
  }
  between(0, a.length, 0, b.length)
  return pairs
}

const numbered = (): ((text: string) => number) => {
  const ids = new Map<string, number>()
  return (text) => { let id = ids.get(text); if (id === undefined) ids.set(text, id = ids.size); return id }
}

// --- Lines ----------------------------------------------------------------------

const bare = (line: string): string => line.trim().replace(/\s+/g, ' ')
const blank = (line: string | undefined): boolean => line === undefined || line.trim() === ''
/** A brace or an empty line: it says nothing about what is around it. */
const slight = (line: string): boolean => !/[\p{L}\p{N}]/u.test(line) && line.trim().length <= 3
const indent = (line: string | undefined): number => (line === undefined || blank(line) ? 0 : line.length - line.trimStart().length)
const toneOf = (l0: number, l1: number, r0: number, r1: number): Tone => (l0 === l1 ? 'add' : r0 === r1 ? 'del' : 'mod')

const blocksOf = (left: string[], right: string[], loose: boolean): Block[] => {
  const id = numbered()
  const pairs = match(left.map((line) => id(bare(line))), right.map((line) => id(bare(line))),
    // A line and what became of it hold together better than two empty ones, which would tear them apart.
    (l0, l1, r0, r1) => pairedLines({ l0, l1, r0, r1 }, left, right), new Set(left.filter(slight).map((line) => id(bare(line)))))
    .filter(([l, r]) => left[l] === right[r] || (loose && bare(left[l]!) === bare(right[r]!)))
  const blocks: Block[] = []
  let [l0, r0] = [0, 0]
  for (const [l, r] of [...pairs, [left.length, right.length] as Pair]) {
    if (l > l0 || r > r0) {
      const last = blocks.at(-1)
      const gap = last ? left.slice(last.l1, l0) : []
      // Two changes with nothing but a brace or two between them are one change.
      const joined = last && gap.length <= 2 && gap.every(slight) && last.tone === 'mod' && toneOf(l0, l, r0, r) === 'mod' && Math.min(last.l1 - last.l0, last.r1 - last.r0, l - l0, r - r0) >= 2
      if (joined) { last.l1 = l; last.r1 = r; last.tone = toneOf(last.l0, l, last.r0, r) } else blocks.push({ l0, l1: l, r0, r1: r, tone: toneOf(l0, l, r0, r) })
    }
    l0 = l + 1
    r0 = r + 1
  }
  blocks.forEach((block, at) => { if (block.tone !== 'mod') slide(block, blocks[at - 1], blocks[at + 1], left, right) })
  return blocks
}

/** What was added between like lines can be said to lie in several places: at the edge of a paragraph it reads best. */
const slide = (block: Block, before: Block | undefined, after: Block | undefined, left: string[], right: string[]): void => {
  const add = block.tone === 'add'
  const text = add ? right : left
  const [start, end] = add ? [block.r0, block.r1] : [block.l0, block.l1]
  const floor = before ? (add ? before.r1 : before.l1) + 1 : 0
  const roof = after ? (add ? after.r0 : after.l0) - 1 : text.length
  let up = 0
  while (start - up > floor && text[start - up - 1] === text[end - up - 1]) up++
  let down = 0
  while (end + down < roof && text[start + down] === text[end + down]) down++
  let best = 0
  let least = Infinity
  for (let by = down; by >= -up; by--) {
    const [from, to] = [start + by, end + by]
    const opens = blank(text[from - 1]) && !blank(text[from])
    const price = indent(text[from]) + indent(text[to]) - (opens ? 5 : 0) - (blank(text[to - 1]) && opens ? 1 : 0)
    if (price < least) { least = price; best = by }
  }
  block.l0 += best; block.l1 += best; block.r0 += best; block.r1 += best
}

// --- Words ----------------------------------------------------------------------

interface Word { line: number; from: number; to: number; text: string }

const WORD = /[\p{L}\p{N}_$]+|[^\s]/gu
const wordsOf = (lines: string[], from: number, to: number): Word[] => {
  const words: Word[] = []
  for (let line = from; line < to; line++) for (const found of lines[line]!.matchAll(WORD)) words.push({ line, from: found.index, to: found.index + found[0].length, text: found[0] })
  return words
}

const spoken = (word: Word): boolean => /[\p{L}\p{N}]/u.test(word.text)
const MOST_WORDS = 8000
const LIKENESS = 0.5
const MOST_CELLS = 40_000

/** How much of two lines is the same, from 0 to 1, by the words in them. */
const likeness = (a: Map<string, number>, b: Map<string, number>, total: number): number => {
  let shared = 0
  for (const [word, times] of a) shared += Math.min(times, b.get(word) ?? 0) * weigh(word)
  return total === 0 ? 1 : (2 * shared) / total
}
const weigh = (word: string): number => (/[\p{L}\p{N}]/u.test(word) ? word.length : 0.3)

/** Which line became which: the likest, in order. Commas and brackets are alike everywhere, so whole lines go first. */
const pairedLines = ({ l0, l1, r0, r1 }: Omit<Block, 'tone'>, left: string[], right: string[]): Pair[] | undefined => {
  const [n, m] = [l1 - l0, r1 - r0]
  if (n * m > MOST_CELLS) return undefined
  const bag = (line: string) => {
    const words = new Map<string, number>()
    let weight = 0
    for (const [word] of line.matchAll(WORD)) { words.set(word, (words.get(word) ?? 0) + 1); weight += weigh(word) }
    return { words, weight }
  }
  const a = left.slice(l0, l1).map(bag)
  const b = right.slice(r0, r1).map(bag)
  const worth = (x: number, y: number): number => {
    const alike = likeness(a[x]!.words, b[y]!.words, a[x]!.weight + b[y]!.weight)
    return alike < LIKENESS ? 0 : (left[l0 + x] === right[r0 + y] ? 1.5 : alike * alike) * (0.05 + Math.min(1, (a[x]!.weight + b[y]!.weight) / 40))
  }
  const best = Array.from({ length: n + 1 }, () => new Float64Array(m + 1))
  for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) {
    const value = worth(x, y)
    best[x]![y] = Math.max(best[x + 1]![y]!, best[x]![y + 1]!, value > 0 ? value + best[x + 1]![y + 1]! : 0)
  }
  const pairs: Pair[] = []
  for (let x = 0, y = 0; x < n && y < m;) {
    const value = worth(x, y)
    if (value > 0 && best[x]![y] === value + best[x + 1]![y + 1]!) pairs.push([l0 + x++, r0 + y++])
    else if (best[x]![y] === best[x + 1]![y]!) x++
    else y++
  }
  return pairs
}

/** A changed block, line by line: those that became one another are compared by the word, the rest came or went. */
const inside = (block: Block, left: string[], right: string[], loose: boolean, marks: Comparison): void => {
  let [l, r] = [block.l0, block.r0]
  for (const [x, y] of [...pairedLines(block, left, right) ?? [], [block.l1, block.r1] as Pair]) {
    if (x > l && y > r) inWords({ l0: l, l1: x, r0: r, r1: y, tone: 'mod' }, left, right, loose, marks)
    else {
      for (let line = l; line < x; line++) marks.left.whole.add(line)
      for (let line = r; line < y; line++) marks.right.whole.add(line)
    }
    if (x < block.l1 && left[x] !== right[y]) inWords({ l0: x, l1: x + 1, r0: y, r1: y + 1, tone: 'mod' }, left, right, loose, marks, true)
    l = x + 1
    r = y + 1
  }
}

const inWords = (block: Block, left: string[], right: string[], loose: boolean, marks: Comparison, alike = false): void => {
  const a = wordsOf(left, block.l0, block.l1)
  const b = wordsOf(right, block.r0, block.r1)
  if (a.length + b.length > MOST_WORDS) return
  const id = numbered()
  const pairs = kept(match(a.map(({ text }) => id(text)), b.map(({ text }) => id(text))), a, b)
  const weight = (words: Word[]): number => words.filter(spoken).reduce((sum, { text }) => sum + text.length, 0)
  const shared = weight(pairs.map(([l]) => a[l]!))
  // Two texts with little in common are read one after the other, and marks all over them only hinder.
  if (!alike && shared < LIKENESS * Math.min(weight(a), weight(b))) return

  const touched = { left: new Set(pairs.map(([l]) => a[l]!.line)), right: new Set(pairs.map(([, r]) => b[r]!.line)) }
  const put = (side: 'left' | 'right', span: Span, line: number): void => { const { spans } = marks[side]; const list = spans.get(line); if (list) list.push(span); else spans.set(line, [span]) }
  const gap = (side: 'left' | 'right', words: Word[], tone: Tone): void => {
    for (let at = 0; at < words.length;) {
      const first = words[at]!
      let last = first
      while (++at < words.length && words[at]!.line === first.line) last = words[at]!
      // A line of nothing but this needs no marks of its own: it is one altogether.
      if (touched[side].has(first.line)) put(side, { from: first.from, to: last.to, tone }, first.line)
      else if (tone !== 'mod') marks[side].whole.add(first.line)
    }
  }
  let [x, y] = [0, 0]
  for (const [l, r] of [...pairs, [a.length, b.length] as Pair]) {
    const tone = toneOf(x, l, y, r)
    gap('left', a.slice(x, l), tone)
    gap('right', b.slice(y, r), tone)
    const [one, other] = [a[l], b[r]]
    if (!loose && one && other && l === x && r === y) {
      // The same words with other space before them.
      const start = (word: Word, before: Word | undefined): number => (before?.line === word.line ? before.to : 0)
      const [from, to] = [start(one, a[l - 1]), start(other, b[r - 1])]
      const heads = (from === 0) === (to === 0)
      if (heads && left[one.line]!.slice(from, one.from) !== right[other.line]!.slice(to, other.from)) {
        const [was, is] = [one.from - from, other.from - to]
        if (was > is) put('left', { from: from + is, to: one.from, tone: 'del' }, one.line)
        else if (is > was) put('right', { from: to + was, to: other.from, tone: 'add' }, other.line)
      }
    }
    x = l + 1
    y = r + 1
  }
}

/** Without the commas and brackets that happened to be alike in the middle of words that are not. */
const kept = (pairs: Pair[], a: Word[], b: Word[]): Pair[] => {
  const result: Pair[] = []
  for (let at = 0; at < pairs.length;) {
    let end = at + 1
    while (end < pairs.length && pairs[end]![0] === pairs[end - 1]![0] + 1 && pairs[end]![1] === pairs[end - 1]![1] + 1) end++
    const run = pairs.slice(at, end)
    const [first, last]: [Pair, Pair] = [run[0]!, run.at(-1)!]
    const before: Pair = pairs[at - 1] ?? [-1, -1]
    const after: Pair = pairs[end] ?? [a.length, b.length]
    const torn = (first[0] - before[0] > 1 && first[1] - before[1] > 1) && (after[0] - last[0] > 1 && after[1] - last[1] > 1)
    const stray = torn && run.length <= 2 && run.every(([l]) => !spoken(a[l]!))
    if (!stray) result.push(...run)
    at = end
  }
  return result
}

/** `loose`: lines that differ only in their spaces are the same. */
export const compare = (left: string[], right: string[], loose = false): Comparison => {
  const marks = (): Marks => ({ spans: new Map(), whole: new Set() })
  const result: Comparison = { blocks: blocksOf(left, right, loose), left: marks(), right: marks() }
  for (const block of result.blocks) if (block.tone === 'mod') inside(block, left, right, loose, result)
  return result
}

// --- Where in the file --------------------------------------------------------------

const NAMES = [
  /^(?:export\s+|default\s+|public\s+|private\s+|protected\s+|static\s+|abstract\s+|async\s+|final\s+|override\s+|pub\s+|data\s+|sealed\s+)*(?:function\*?|class|interface|enum|struct|trait|impl|def|fun|func|fn|module|namespace|type)\s+([\p{L}\p{N}_$]+)/u,
  /^(?:export\s+)?(?:const|let|var|val)\s+([\p{L}\p{N}_$]+)/u,
  /^(?:(?:public|private|protected|static|async|get|set|readonly)\s+)*([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:\([^;]*\{$|[:=]\s*(?:async\s*)?(?:\(.*=>|function|\{$))/u,
]
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'else', 'do', 'try', 'with', 'await'])

/** What encloses a line, the outermost first. Read off the indentation, so it holds for most languages and is sure in none. */
export const scopeOf = (lines: string[], at: number): string[] => {
  while (at < lines.length && blank(lines[at])) at++
  const names: string[] = []
  for (let line = at, depth = at < lines.length ? indent(lines[at]) : 0; line-- > 0 && depth > 0;) {
    if (blank(lines[line]) || indent(lines[line]) >= depth) continue
    depth = indent(lines[line])
    const text = lines[line]!.trim()
    const name = NAMES.map((one) => one.exec(text)?.[1]).find(Boolean)
    if (name && !NOT_NAMES.has(name)) names.unshift(name)
  }
  return names
}
