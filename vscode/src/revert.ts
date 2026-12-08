import type { FileEdit } from '../../webview/src/protocol'

/**
 * Taking an agent's edits back out of a file and putting them in again - the plugin's ChangeRevert.kt, rule for
 * rule. The one that matters: a file that no longer holds what the agent wrote is left alone and reported.
 */
export type Reverted = { kind: 'text'; text: string } | { kind: 'delete' } | { kind: 'changed' }

const CHANGED: Reverted = { kind: 'changed' }
const CONTEXT = 3

interface Lines { lines: string[]; ends: boolean }
type Patch = Extract<FileEdit, { kind: 'patch' }>

const linesOf = (text: string): Lines => {
  const plain = text.replaceAll('\r\n', '\n')
  if (!plain) return { lines: [], ends: false }
  const ends = plain.endsWith('\n')
  return { lines: (ends ? plain.slice(0, -1) : plain).split('\n'), ends }
}
const textOf = ({ lines, ends }: Lines): string => lines.join('\n') + (ends && lines.length ? '\n' : '')
const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i])
const matches = (lines: string[], block: string[], at: number): boolean => block.every((line, i) => lines[at + i] === line)

const find = (lines: string[], block: string[], expected: number): number | null => {
  const last = lines.length - block.length
  if (last < 0) return null
  const start = Math.min(Math.max(expected, 0), last)
  for (let distance = 0; distance <= Math.max(start, last - start); distance++) {
    for (const at of [start - distance, start + distance]) {
      if (at >= 0 && at <= last && matches(lines, block, at)) return at
    }
  }
  return null
}

const sides = (raw: string[]) => {
  const before: string[] = []
  const after: string[] = []
  let beforeBare = false, afterBare = false, changed = false
  let last = ' ', lead = 0, trail = 0
  for (const line of raw) {
    if (line.startsWith('\\')) {
      if (last !== '+') beforeBare = true
      if (last !== '-') afterBare = true
      continue
    }
    const mark = line[0] ?? ' '
    const body = line.slice(1).replace(/\r$/, '')
    if (mark !== '+') before.push(body)
    if (mark !== '-') after.push(body)
    if (mark === '-' || mark === '+') { changed = true; trail = 0 }
    else if (changed) trail++
    else lead++
    last = mark
  }
  return { before, after, beforeBare, afterBare, atTop: lead < CONTEXT, atBottom: trail < CONTEXT }
}

const apply = (text: Lines, patch: Patch, forward: boolean, anchored: boolean): Lines | null => {
  let { lines, ends } = text
  for (const hunk of [...patch.hunks].reverse()) {
    const side = sides(hunk.lines)
    const [found, put, bare] = forward ? [side.before, side.after, side.afterBare] : [side.after, side.before, side.beforeBare]
    const start = forward ? hunk.oldStart ?? hunk.newStart : hunk.newStart
    let at: number | null
    if (anchored && side.atTop && side.atBottom) at = same(found, lines) ? 0 : null
    else if (anchored && side.atTop) at = found.length <= lines.length && matches(lines, found, 0) ? 0 : null
    else if (anchored && side.atBottom) {
      const tail = lines.length - found.length
      at = tail >= 0 && matches(lines, found, tail) ? tail : null
    } else if (found.length === 0) at = Math.min(Math.max(start, 0), lines.length)
    else at = find(lines, found, start - 1)
    if (at === null) return null
    const reachesEnd = at + found.length === lines.length
    lines = [...lines.slice(0, at), ...put, ...lines.slice(at + found.length)]
    if (reachesEnd) ends = !bare
  }
  return { lines, ends }
}

const undo = (current: string, edits: FileEdit[], anchored = false): Reverted => {
  let text = linesOf(current)
  for (const edit of [...edits].reverse()) {
    if (edit.kind === 'create') return same(text.lines, linesOf(edit.content).lines) ? { kind: 'delete' } : CHANGED
    if (edit.kind === 'remove') return CHANGED
    const next = apply(text, edit, false, anchored)
    if (!next) return CHANGED
    text = next
  }
  return { kind: 'text', text: textOf(text) }
}

const redo = (current: string | null, edits: FileEdit[], anchored = false): Reverted => {
  const first = edits[0]
  if (!first) return CHANGED
  if (first.kind === 'create' && current !== null) {
    const made = redo(null, edits, anchored)
    return made.kind === 'text' && same(linesOf(current).lines, linesOf(made.text).lines) ? { kind: 'text', text: current } : CHANGED
  }
  let text: Lines
  if (current !== null) text = linesOf(current)
  else if (first.kind === 'create') text = linesOf(first.content)
  else return CHANGED
  for (const edit of current === null ? edits.slice(1) : edits) {
    if (edit.kind === 'create') return CHANGED
    if (edit.kind === 'remove') return text.lines.length === 0 ? { kind: 'delete' } : CHANGED
    const next = apply(text, edit, true, anchored)
    if (!next) return CHANGED
    text = next
  }
  return { kind: 'text', text: textOf(text) }
}

export const removes = (edits: FileEdit[]): boolean => edits.at(-1)?.kind === 'remove'

/** [current] is null for a file that is not there; a removed file is brought back from what was removed. */
export const revert = (current: string | null, edits: FileEdit[]): Reverted => {
  if (current === null) return removes(edits) ? undo('', edits.slice(0, -1)) : CHANGED
  const undone = undo(current, edits)
  if (undone.kind !== 'changed' || edits[0]?.kind === 'create') return undone
  return redo(current, edits, true).kind === 'text' ? { kind: 'text', text: current } : CHANGED
}

export const bringBack = (current: string | null, edits: FileEdit[]): Reverted => {
  const redone = redo(current, edits)
  if (redone.kind !== 'changed' || current === null) return redone
  return undo(current, edits, true).kind !== 'changed' ? { kind: 'text', text: current } : CHANGED
}
