import { describe, expect, it } from 'vitest'
import { compare, match, scopeOf, type Block } from '../src/git/compare'

const lines = (text: string) => text.split('\n')
const short = ({ blocks }: { blocks: Block[] }) => blocks.map(({ l0, l1, r0, r1, tone }) => `${tone} ${l0}-${l1} ${r0}-${r1}`)
/** The marked words of one side. */
const said = (text: string[], spans: Map<number, { from: number; to: number; tone: string }[]>) =>
  [...spans].flatMap(([line, list]) => list.map(({ from, to, tone }) => `${tone}:${text[line]!.slice(from, to)}`))

/** Applying every block to the old text has to give the new one, or a change would be hidden. */
const rebuilt = (left: string[], right: string[]) => {
  const out: string[] = []
  let at = 0
  for (const { l0, l1, r0, r1 } of compare(left, right).blocks) { out.push(...left.slice(at, l0), ...right.slice(r0, r1)); at = l1 }
  return [...out, ...left.slice(at)]
}

describe('matching', () => {
  it('is a chain rising on both sides and alike in every link, as long as the longest there is', () => {
    let seed = 7
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
    for (let round = 0; round < 300; round++) {
      const make = () => Array.from({ length: random(25) }, () => random(3))
      const [a, b] = [make(), make()]
      const pairs = match(a, b)
      pairs.forEach(([l, r], at) => {
        expect(a[l]).toBe(b[r])
        if (at > 0) { expect(l).toBeGreaterThan(pairs[at - 1]![0]); expect(r).toBeGreaterThan(pairs[at - 1]![1]) }
      })
    }
    expect(match([1, 2, 1, 2], [2, 1, 2, 1]).length).toBe(3)
  })
})

describe('lines', () => {
  it('tells what was added, removed and changed', () => {
    expect(short(compare(lines('a\nb\nc'), lines('a\nb\nnew\nc')))).toEqual(['add 2-2 2-3'])
    expect(short(compare(lines('a\nb\nc'), lines('a\nc')))).toEqual(['del 1-2 1-1'])
    expect(short(compare(lines('a\nb\nc'), lines('a\nB\nc')))).toEqual(['mod 1-2 1-2'])
    expect(short(compare(lines('a\nb'), lines('a\nb')))).toEqual([])
    expect(short(compare([], lines('a\nb')))).toEqual(['add 0-0 0-2'])
  })

  it('never loses a change', () => {
    let seed = 3
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n
    const words = ['{', '}', '', 'one', '  one', 'two', 'three(a, b)', '  }', 'x = 1']
    for (let round = 0; round < 400; round++) {
      const left = Array.from({ length: random(40) }, () => words[random(words.length)]!)
      const right = left.flatMap((line) => (random(6) === 0 ? [] : random(6) === 0 ? [line, words[random(words.length)]!] : [line]))
      expect(rebuilt(left, right)).toEqual(right)
    }
  })

  it('takes a new function whole rather than from the brace of the one before', () => {
    const left = lines('function a() {\n  x()\n}\n\nfunction c() {\n  z()\n}')
    const right = lines('function a() {\n  x()\n}\n\nfunction b() {\n  y()\n}\n\nfunction c() {\n  z()\n}')
    expect(short(compare(left, right))).toEqual(['add 4-4 4-8'])
  })

  it('keeps a changed line with what it was, whatever blank lines lie around it', () => {
    const left = lines('function count(list) {\n  return list.length\n}\n\nexport const Title = <h1 class="a">text</h1>\n')
    const right = lines('export const Title = <h1 class="a b">text</h1>\n\nexport const Empty = () => {\n  go()\n}\n')
    const { blocks, left: old, right: marks } = compare(left, right)
    expect(said(right, marks.spans)).toEqual(['add:b'])
    expect([...old.whole].length + blocks.length).toBeGreaterThan(0)
    expect(blocks.some(({ l0, l1, r0, r1 }) => l0 <= 4 && 4 < l1 && r0 <= 0 && 0 < r1)).toBe(true)
  })

  it('counts spaces, unless told not to', () => {
    const [left, right] = [lines('if (x) {\n  y()\n}'), lines('if (x) {\n    y()\n}')]
    const strict = compare(left, right)
    expect(short(strict)).toEqual(['mod 1-2 1-2'])
    expect(strict.right.spans.get(1)).toEqual([{ from: 2, to: 4, tone: 'add' }])
    expect(compare(left, right, true).blocks).toEqual([])
  })

  it('copes with a file rewritten from top to bottom', () => {
    const many = (word: string) => Array.from({ length: 4000 }, (_, at) => `${word} ${at}`)
    expect(short(compare(many('a'), many('b')))).toEqual(['mod 0-4000 0-4000'])
  })
})

describe('words', () => {
  it('marks only those that changed, by what happened to them', () => {
    const left = ['const total = price * count']
    const right = ['const total = price * amount + tax']
    const { right: marks, left: old } = compare(left, right)
    expect(said(right, marks.spans)).toEqual(['mod:amount + tax'])
    expect(said(left, old.spans)).toEqual(['mod:count'])
    const more = ['call(a, b, c)']
    expect(said(more, compare(['call(a, b)'], more).right.spans)).toEqual(['add:, c'])
  })

  it('tells a line added inside a changed block from the changed one', () => {
    const left = ['const a = first(one)']
    const right = ['const a = second(one)', 'const fresh = 1']
    const { blocks, right: marks } = compare(left, right)
    expect(blocks).toHaveLength(1)
    expect([...marks.whole]).toEqual([1])
    expect(said(right, marks.spans)).toEqual(['mod:second'])
  })

  it('compares a line with the one it became, and not with the end of another', () => {
    const left = ['import { useState } from "react";', 'gone(forever);']
    const right = ['import { useMemo, useState } from "react";', 'import { track } from "./analytics";', 'start();']
    const { right: marks, left: old } = compare(left, right)
    expect(said(right, marks.spans)).toEqual(['add:useMemo,'])
    expect(said(left, old.spans)).toEqual([])
  })

  it('follows a line broken into several', () => {
    const left = ['call(firstArgument, secondArgument)']
    const right = ['call(', '  firstArgument,', '  thirdArgument,', '  secondArgument,', ')']
    expect(said(right, compare(left, right).right.spans)).not.toContain('mod:firstArgument')
  })

  it('leaves alone what has nothing in common', () => {
    const { left, right } = compare(['return render(page, options)'], ['throw new Error("no")'])
    expect(left.spans.size + right.spans.size).toBe(0)
  })
})

describe('what encloses a line', () => {
  it('is read off the indentation', () => {
    const text = lines('class Shop {\n  async sell(item) {\n    if (item) {\n      pay()\n    }\n  }\n}\nconst motion = {\n  a: 1,\n}')
    expect(scopeOf(text, 3)).toEqual(['Shop', 'sell'])
    expect(scopeOf(text, 8)).toEqual(['motion'])
    expect(scopeOf(text, 0)).toEqual([])
  })
})
