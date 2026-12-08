import './view.css'
import { el, svg, tool } from './dom'
import type { Change } from '../git'
import type { FromView, Picked, ShownRepo, ShownStash, ToView } from '../messages'

declare const acquireVsCodeApi: () => { postMessage(message: FromView): void; getState(): Saved | undefined; setState(state: Saved): void }
interface Saved { checked: string[]; parts?: [string, string[]][]; closed: string[]; message: string; height: number }

const host = acquireVsCodeApi()
const kept = host.getState()
const send = (message: FromView): void => host.postMessage(message)

let repos: ShownRepo[] = []
let stashes: ShownStash[] = []
let ready = false
let busy: '' | 'commit' | 'write' = ''
let height = kept?.height ?? 0
let tab: 'commit' | 'stash' = 'commit'
const checked = new Set(kept?.checked ?? [])
/** Of the ticked, those not ticked whole, and what of them is. */
const parts = new Map(kept?.parts ?? [])
/** Folded groups. Files git does not know are many and seldom wanted, so theirs starts folded. */
const closed = new Set(kept?.closed ?? ['unversioned'])
/** The row last pressed, for the buttons on top and the arrow keys. */
let current = ''
/** What was in the box before Amend put the last commit's message there. */
let beforeAmend: string | undefined

const key = (root: string, path: string): string => `${root}\0${path}`

// --- What is ticked ---------------------------------------------------------------

const known = (change: Change): boolean => change.kind !== 'U'
const pickedNow = (): Picked => repos.flatMap(({ root, changes }) => {
  const paths = changes.filter(({ path }) => checked.has(key(root, path))).map(({ path }) => path)
  const some = Object.fromEntries(paths.flatMap((path) => { const part = parts.get(key(root, path)); return part ? [[path, part] as const] : [] }))
  return paths.length ? [{ root, paths, ...(Object.keys(some).length ? { parts: some } : {}) }] : []
})
const count = (picked: Picked): number => picked.reduce((sum, { paths }) => sum + paths.length, 0)
/** The ticked files, or the one the cursor is on when none are. */
const aimed = (): Picked => {
  const picked = pickedNow()
  if (picked.length > 0) return picked
  const [root, path] = current.startsWith('file:') ? current.slice(5).split('\0') : []
  return root && path ? [{ root, paths: [path] }] : []
}

let told: string | undefined
const save = (): void => {
  host.setState({ checked: [...checked], parts: [...parts], closed: [...closed], message: beforeAmend ?? box.value, height })
  if (!ready) return
  const picked = pickedNow()
  const now = JSON.stringify(picked)
  if (now !== told) { told = now; send({ type: 'ticked', picked }) }
}

// --- The page -----------------------------------------------------------------------

const tree = el('div', { class: 'tree', role: 'tree', tabindex: '0', 'aria-label': 'Changed files' })
const box = el('textarea', { placeholder: 'Commit message', 'aria-label': 'Commit message', spellcheck: 'true' })
const amend = el('input', { type: 'checkbox', id: 'amend' })
const write = el('button', { class: 'write', title: 'Let Claude write the message from the ticked files', onclick: () => send({ type: 'write', picked: pickedNow() }) }, svg('sparkle'), el('span', {}, 'Write with AI'))
const commitButton = el('button', { class: 'primary', onclick: () => commit(false) }, 'Commit')
const pushButton = el('button', { class: 'secondary', onclick: () => commit(true) }, 'Commit and Push…')
const grip = el('div', { class: 'grip' })
const tools = el('div', { class: 'tools' })
const foot = el('div', { class: 'foot' },
  grip,
  el('div', { class: 'row' },
    el('label', { class: 'amend', title: 'Change the last commit instead of making a new one' }, amend, 'Amend'),
    el('span', { class: 'space' }),
    tool('history', 'Earlier messages', () => send({ type: 'history' })),
    write),
  box,
  el('div', { class: 'row buttons' }, commitButton, pushButton))
const tabs = (['commit', 'stash'] as const).map((name) =>
  el('button', { class: 'tab', role: 'tab', onclick: () => { tab = name; draw() } }, name === 'commit' ? 'Commit' : 'Stash'))
document.body.append(el('div', { class: 'tabs', role: 'tablist' }, ...tabs), tools, tree, foot)

tools.append(
  tool('refresh', 'Refresh', () => send({ type: 'refresh' }), 'green'),
  tool('undo', 'Roll back the ticked files', () => { const picked = aimed(); if (picked.length) send({ type: 'rollBack', picked }) }, 'orange'),
  tool('diff', 'Show the difference', () => { const [one] = aimed(); if (one) send({ type: 'diff', root: one.root, path: one.paths[0]! }) }, 'blue'),
  tool('stash', 'Stash the ticked files', () => send({ type: 'stash', picked: pickedNow() }), 'purple'),
  el('span', { class: 'split' }),
  tool('expand', 'Expand all', () => { closed.clear(); draw() }),
  tool('collapse', 'Collapse all', () => { for (const repo of repos) { closed.add(repo.root); closed.add(`u:${repo.root}`) } draw() }),
)

const commit = (push: boolean): void => {
  if (busy || !box.value.trim()) { box.focus(); return }
  send({ type: 'commit', picked: pickedNow(), message: box.value, amend: amend.checked, push })
}

const buttons = (): void => {
  const n = count(pickedNow())
  const can = !busy && box.value.trim() !== '' && (n > 0 || amend.checked)
  commitButton.disabled = pushButton.disabled = !can
  commitButton.textContent = busy === 'commit' ? 'Committing…' : amend.checked ? 'Amend Commit' : 'Commit'
  pushButton.textContent = amend.checked ? 'Amend and Push…' : 'Commit and Push…'
  write.disabled = busy !== '' || n === 0
  write.classList.toggle('busy', busy === 'write')
  write.lastElementChild!.textContent = busy === 'write' ? 'Writing…' : 'Write with AI'
}

box.value = kept?.message ?? ''
if (height) foot.style.height = `${height}px`
box.addEventListener('input', () => { buttons(); save() })
box.addEventListener('keydown', (event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); commit(false) } })
amend.addEventListener('change', () => {
  if (amend.checked) { beforeAmend = box.value; send({ type: 'amend', picked: pickedNow() }) }
  else { box.value = beforeAmend ?? ''; beforeAmend = undefined }
  buttons()
})

grip.addEventListener('pointerdown', (start) => {
  const from = foot.offsetHeight
  grip.setPointerCapture(start.pointerId)
  const move = (event: PointerEvent) => {
    height = Math.max(150, Math.min(innerHeight - 160, from + start.clientY - event.clientY))
    foot.style.height = `${height}px`
  }
  grip.addEventListener('pointermove', move)
  grip.addEventListener('lostpointercapture', () => { grip.removeEventListener('pointermove', move); save() }, { once: true })
})

// --- The rows -------------------------------------------------------------------

interface Row { id: string; level: number; content: (Node | string)[]; files?: string[]; fold?: string; press?: () => void; context?: object; title?: string }

const rowOf = ({ id, level, content, files, fold, press, context, title }: Row): HTMLElement => {
  const node = el('div', {
    class: `line ${id === current ? 'current' : ''}`, role: 'treeitem', 'data-id': id, 'data-fold': fold, title, 'aria-level': level + 1,
    'aria-expanded': fold ? String(!closed.has(fold)) : undefined, 'aria-selected': String(id === current),
    'data-vscode-context': JSON.stringify({ preventDefaultContextMenuItems: true, ...context }),
    onclick: (event: MouseEvent) => {
      current = id
      if (event.target instanceof HTMLInputElement) return
      if (press) press()
      else if (fold) toggle(fold)
      draw()
    },
  })
  node.style.paddingLeft = `${6 + level * 16}px`
  node.append(fold ? el('span', { class: `fold ${closed.has(fold) ? '' : 'open'}` }, svg('chevron')) : el('span', { class: 'fold' }))
  if (files) {
    const on = files.filter((one) => checked.has(one)).length
    const tick = el('input', { type: 'checkbox', tabindex: '-1', 'aria-label': `Include ${title ?? id}`, onchange: () => { tickAll(files, tick.checked) } })
    const some = files.some((one) => parts.has(one))
    tick.checked = on > 0 && on === files.length && !some
    tick.indeterminate = on > 0 && !tick.checked
    tick.disabled = files.length === 0
    node.append(tick)
  }
  node.append(...content)
  return node
}

const toggle = (fold: string): void => { if (!closed.delete(fold)) closed.add(fold) }
const tickAll = (files: string[], on: boolean): void => { for (const one of files) { parts.delete(one); if (on) checked.add(one); else checked.delete(one) } draw() }
const files = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`
const MOST_ROWS = 500

const groupRows = (title: string, id: string, which: (change: Change) => boolean): HTMLElement[] => {
  const groups = repos.map((repo) => ({ repo, list: repo.changes.filter(which) })).filter(({ list }) => list.length > 0)
  if (groups.length === 0) return []
  const all = groups.flatMap(({ repo, list }) => list.map(({ path }) => key(repo.root, path)))
  const rows = [rowOf({ id, level: 0, fold: id, files: all, title, content: [el('b', {}, title), el('span', { class: 'dim' }, files(all.length))] })]
  if (closed.has(id)) return rows
  for (const { repo, list } of groups) {
    const fold = id === 'changes' ? repo.root : `u:${repo.root}`
    rows.push(rowOf({
      id: `repo:${fold}`, level: 1, fold, files: list.map(({ path }) => key(repo.root, path)), title: repo.folder,
      content: [
        el('span', { class: 'swatch', color: repo.color }), el('span', { class: 'name' }, repo.name), el('span', { class: 'dim' }, files(list.length)),
        el('button', { class: 'branch', tabindex: '-1', title: `Branches of ${repo.name}`, onclick: (event: Event) => { event.stopPropagation(); send({ type: 'branch', root: repo.root }) } },
          `${repo.branch}${repo.behind ? ` ↓${repo.behind}` : ''}${repo.ahead ? ` ↑${repo.ahead}` : ''}`),
        ...(repo.unfinished ? [el('span', { class: 'warn' }, repo.unfinished)] : []),
      ],
    }))
    if (closed.has(fold)) continue
    for (const change of list.slice(0, MOST_ROWS)) {
      const at = change.path.lastIndexOf('/')
      const { root } = repo
      rows.push(rowOf({
        id: `file:${key(root, change.path)}`, level: 2, files: [key(root, change.path)], title: change.from ? `${change.from} → ${change.path}` : change.path,
        context: { webviewSection: 'file', root, path: change.path },
        press: () => send({ type: 'diff', root, path: change.path }),
        content: [el('span', { class: `file ${change.kind}` }, change.path.slice(at + 1)), el('span', { class: 'dim path' }, change.path.slice(0, Math.max(0, at))), el('span', { class: `kind ${change.kind}` }, change.kind === 'C' ? '!' : change.kind)],
      }))
    }
    if (list.length > MOST_ROWS) rows.push(el('div', { class: 'note' }, `and ${list.length - MOST_ROWS} more`))
  }
  return rows
}

const stashRows = (): HTMLElement[] => stashes.map((one) => {
  const button = (text: string, what: 'apply' | 'pop' | 'drop', title: string) => el('button', { class: 'small', title, onclick: (event: Event) => { event.stopPropagation(); send({ type: 'unstash', sha: one.sha, what }) } }, text)
  return el('div', { class: 'stash' },
    el('div', { class: 'stashName' }, el('span', { class: 'swatch', color: one.color }), el('span', { class: 'name' }, one.message)),
    el('div', { class: 'dim' }, `${one.repo} · ${one.when}`),
    el('div', { class: 'row' }, button('Unstash', 'pop', 'Bring it back and remove it from this list'), button('Apply', 'apply', 'Bring it back and keep it here too'), button('Delete', 'drop', 'Throw it away')))
})

const draw = (): void => {
  const top = tree.scrollTop
  tabs.forEach((node, at) => node.setAttribute('aria-selected', String((at === 0) === (tab === 'commit'))))
  tabs[1]!.textContent = stashes.length ? `Stash ${stashes.length}` : 'Stash'
  document.body.dataset['tab'] = tab
  const broken = repos.filter(({ error }) => error).map(({ name, error }) => el('div', { class: 'note bad', title: error }, `${name}: ${error}`))
  const rows = tab === 'stash' ? stashRows() : [...broken, ...groupRows('Changes', 'changes', known), ...groupRows('Unversioned Files', 'unversioned', (one) => !known(one))]
  const empty = !ready ? 'Looking for repositories…' : tab === 'stash' ? 'Nothing is stashed.'
    : repos.length === 0 ? 'There is no Git repository in this folder.' : `No changes in ${repos.length === 1 ? repos[0]!.name : `${repos.length} repositories`}.`
  tree.replaceChildren(...(rows.length ? rows : [el('div', { class: 'empty' }, empty)]))
  tree.scrollTop = top
  buttons()
  save()
}

tree.addEventListener('keydown', (event) => {
  const lines = [...tree.querySelectorAll<HTMLElement>('.line')]
  const at = lines.findIndex((node) => node.dataset['id'] === current)
  const node = lines[at]
  const fold = node?.dataset['fold']
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') current = lines[Math.max(0, Math.min(lines.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.dataset['id'] ?? current
  else if (event.key === 'ArrowRight' && fold) closed.delete(fold)
  else if (event.key === 'ArrowLeft' && fold) closed.add(fold)
  else if (event.key === ' ' && node) node.querySelector<HTMLInputElement>('input')?.click()
  else if (event.key === 'Enter' && node) node.click()
  else return
  event.preventDefault()
  draw()
  tree.querySelector('.current')?.scrollIntoView({ block: 'nearest' })
})

window.addEventListener('message', ({ data }: MessageEvent<ToView>) => {
  if (data.type === 'state') {
    ({ repos, stashes, ready } = data)
    if (ready) {
      const there = new Set(repos.flatMap(({ root, changes }) => changes.map(({ path }) => key(root, path))))
      for (const one of checked) if (!there.has(one)) { checked.delete(one); parts.delete(one) }
    }
    draw()
  } else if (data.type === 'busy') { busy = data.what; buttons() }
  else if (data.type === 'message') { box.value = data.text; buttons(); save() }
  else if (data.type === 'tick') {
    const one = key(data.root, data.path)
    if (data.on && data.parts) { checked.add(one); parts.set(one, data.parts); draw() } else tickAll([one], data.on)
  }
  else if (data.type === 'point') {
    current = `file:${key(data.root, data.path)}`
    draw()
    tree.querySelector('.current')?.scrollIntoView({ block: 'nearest' })
  } else if (data.type === 'committed') {
    // What is left of a file committed in part was left out on purpose.
    for (const one of [...parts.keys()]) if (data.roots.includes(one.slice(0, one.indexOf('\0')))) { parts.delete(one); checked.delete(one) }
    draw()
    if (!data.all) return
    amend.checked = false
    beforeAmend = undefined
    box.value = ''
    buttons()
    save()
  }
})

draw()
send({ type: 'ready' })
