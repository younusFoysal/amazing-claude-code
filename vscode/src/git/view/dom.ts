type Props = Record<string, unknown>
export const el = <T extends keyof HTMLElementTagNameMap>(tag: T, props: Props = {}, ...children: (Node | string | undefined | false)[]): HTMLElementTagNameMap[T] => {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value as EventListener)
    else if (name === 'color') node.style.setProperty('--color', String(value))
    else node.setAttribute(name, value === true ? '' : String(value))
  }
  for (const child of children) if (child) node.append(child)
  return node
}

const PATHS: Record<string, string> = {
  refresh: 'M13 8a5 5 0 1 1-1.5-3.6M13 2v3h-3',
  undo: 'M3 6h6.5a3.5 3.5 0 0 1 0 7H6M5.5 3 2.5 6l3 3',
  diff: 'M5 2v8M2 7l3 3 3-3M11 14V6M8 9l3-3 3 3',
  stash: 'M2 9v4h12V9M8 2v7M5 6l3 3 3-3',
  expand: 'M4 6l4-4 4 4M4 10l4 4 4-4',
  collapse: 'M4 2l4 4 4-4M4 14l4-4 4 4',
  history: 'M8 4.5V8l2.5 1.5M2.5 8A5.5 5.5 0 1 0 4.5 3.8M4.5 1.5v2.6h2.6',
  sparkle: 'M7 2l1.3 3.7L12 7 8.3 8.3 7 12 5.7 8.3 2 7l3.7-1.3zM12.5 10.5v4M10.5 12.5h4',
  chevron: 'M6 4l4 4-4 4',
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  back: 'M13 8H3M7 4L3 8l4 4',
  next: 'M3 8h10M9 4l4 4-4 4',
  edit: 'M3 13l.6-2.6L11 3l2 2-7.4 7.4zM9.5 4.5l2 2',
  fold: 'M2 8h2M6 8h1M9 8h1M12 8h2M8 1v4M6 3.5L8 5.5l2-2M8 15v-4M6 12.5l2-2 2 2',
  space: 'M2 9v3h12V9',
  split: 'M2 3h12v10H2zM8 3v10',
  unified: 'M2 3h12v10H2z',
  putBack: 'M4 4l4 4-4 4M8.5 4l4 4-4 4',
  branch: 'M5 3.5v9M5 9c0-2 6-1 6-4M5 2a1.5 1.5 0 1 0 .01 0M5 11a1.5 1.5 0 1 0 .01 0M11 2a1.5 1.5 0 1 0 .01 0',
}
export const svg = (name: string): SVGElement => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  node.setAttribute('viewBox', '0 0 16 16')
  node.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', PATHS[name] ?? '')
  node.append(path)
  return node
}
export const tool = (name: string, title: string, onclick: () => void, tone = ''): HTMLButtonElement =>
  el('button', { class: `tool ${tone}`, title, 'aria-label': title, onclick }, svg(name))
