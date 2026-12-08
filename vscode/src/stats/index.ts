import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { StatisticsData } from '../../../webview/src/protocol'
import { claudeHome } from '../cli'
import type { MakeFeature } from '../feature'
import { transcriptPath } from '../transcripts'
import { evaluate } from './achievements'
import { dateOf, daysTogether, figure, keyOf, MARKS, minutesOf, SUMS, tokensByDay, tokensByProject, type Book } from './book'
import { Collector } from './collector'
import { Ledger } from './ledger'
import { Tokens } from './tokens'

const TICK_MS = 30_000
const TOKENS_EVERY_MS = 60_000

export const payload = (book: Book, key: string, ide: string, reading: boolean, now = Date.now()): StatisticsData => {
  const spent = tokensByProject(book)
  return {
    now, since: book.since, today: dateOf(now), ide, devicesPaired: book.devicesPaired,
    project: { key, name: book.projects[key]?.name ?? '' },
    projects: [...new Set([...Object.keys(book.projects), ...spent.keys()])].map((one) => ({ key: one, name: book.projects[one]?.name || spent.get(one)?.name || '', tokens: spent.get(one)?.tokens ?? {} })),
    days: daysTogether(book).map(([date, day]) => ({
      date, minutes: minutesOf(day),
      ...Object.fromEntries([...SUMS, ...MARKS].map((name) => [name, figure(day, name)] as const).filter(([, value]) => value !== 0)),
      filesTouched: day.files?.length ?? 0,
      ...(day.tools ? { tools: day.tools } : {}), ...(day.models ? { models: day.models } : {}),
    })),
    tokensReading: reading, tokens: tokensByDay(book), achievements: evaluate(book, now, dateOf),
  }
}

/** The figures are counted and kept on this machine; nothing of them goes anywhere. */
export const statistics: MakeFeature = (hub) => {
  const { at } = hub
  const log = (text: string): void => at.log(text)
  const key = keyOf(at.cwd)
  const ledger = new Ledger(join(at.storageDir, 'statistics.json'), log, (book) => void evaluate(book, Date.now(), dateOf))
  const tokens = new Tokens(join(claudeHome(), 'projects'), ledger, log)
  const collector = new Collector(key, at.projectName, ledger, {
    tab: (id) => { const tab = hub.tabs().find((one) => one.id === id); return tab && { parentGroup: tab.data.groupId, depth: tab.data.depth } },
    running: () => hub.tabs().filter((tab) => tab.status === 'running').map((tab) => tab.id),
    touched: (id) => { const path = transcriptPath(at.cwd, id); return path ? statSync(path, { throwIfNoEntry: false })?.mtimeMs : undefined },
  })
  const ticker = setInterval(() => collector.tick(), TICK_MS)
  return {
    name: 'statistics',
    handle(message) {
      if (message.type === 'stat') return true
      if (message.type !== 'statistics') return false
      if (Date.now() - tokens.readAt(ledger.read()) > TOKENS_EVERY_MS) void tokens.refresh()
      const book = ledger.read()
      const earned = JSON.stringify(book.earned)
      hub.send({ type: 'statistics', ...payload(book, key, 'VS Code', tokens.reading) })
      // A tier just crossed is written down now rather than with the next thing counted.
      if (JSON.stringify(book.earned) !== earned) ledger.update(() => {})
      return true
    },
    heard: (message) => collector.heard(message),
    sent: (message) => collector.sent(message),
    line: (tab, event) => collector.line(tab.id, event),
    dispose() {
      clearInterval(ticker)
      tokens.stop()
      ledger.close()
    },
  }
}
