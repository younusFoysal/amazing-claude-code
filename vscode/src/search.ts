import type { PaintedTerm, SearchHit } from '../../webview/src/protocol'
import { listTranscripts, parseLine, personSaid, readLines, summarize, textOf } from './transcripts'

const MAX_HITS = 200
const MAX_TEXT = 4000

export interface Query { query: string; matchCase?: boolean; wholeWords?: boolean }

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Every word has to be there; a phrase in quotes is one word. */
export const termsOf = (query: string): string[] =>
  [...query.matchAll(/"([^"]+)"|(\S+)/g)].map((match) => (match[1] ?? match[2] ?? '').trim()).filter(Boolean).slice(0, 8)

export const matcher = ({ query, matchCase, wholeWords }: Query) => {
  const terms = termsOf(query)
  const patterns = terms.map((term) => {
    const body = wholeWords ? `(?<![\\p{L}\\p{N}_])${escape(term)}(?![\\p{L}\\p{N}_])` : escape(term)
    return new RegExp(body, matchCase ? 'gu' : 'giu')
  })
  return {
    terms,
    spans(text: string): [number, number][] | undefined {
      if (patterns.length === 0) return undefined
      const found: [number, number][] = []
      for (const pattern of patterns) {
        const spans = [...text.matchAll(pattern)].map((match): [number, number] => [match.index, match.index + match[0].length])
        if (spans.length === 0) return undefined
        found.push(...spans)
      }
      found.sort((a, b) => a[0] - b[0])
      // Two words may share letters, and a painted stretch inside another is drawn twice.
      return found.filter((span, index) => index === 0 || span[0] >= found[index - 1]![1])
    },
  }
}

export const search = async (cwd: string, query: Query, only: string | undefined, cancelled: () => boolean) => {
  const { terms, spans } = matcher(query)
  const hits: SearchHit[] = []
  const conversations = new Set<string>()
  let chat = 0, project = 0
  for (const { id, path } of listTranscripts(cwd)) {
    // Between files the editor gets its turn: a hundred transcripts are hundreds of megabytes.
    await new Promise((resolve) => setImmediate(resolve))
    if (cancelled()) return undefined
    let summary: ReturnType<typeof summarize> | undefined
    for (const line of readLines(path)) {
      if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue
      const event = parseLine(line)
      if (!event || event['isSidechain'] || !event['uuid']) continue
      const text = event['type'] === 'user' ? personSaid(event) : textOf(event['message']?.content).trim()
      const at = text ? spans(text) : undefined
      if (!text || !at) continue
      project++
      if (id === only) chat++
      conversations.add(id)
      const start = Math.max(0, at[0]![0] - 60)
      const snippet = text.slice(start, start + 240)
      summary ??= summarize(path)
      hits.push({
        conversationId: id, uuid: event['uuid'], speaker: event['type'] === 'user' ? 'you' : 'claude',
        at: Date.parse(event['timestamp'] ?? '') || 0,
        title: summary.title, named: summary.source !== 'heuristic', titleSource: summary.source, messages: summary.messages,
        length: text.length, snippet,
        spans: at.filter(([, to]) => to - start <= snippet.length).map(([from, to]) => [from - start, to - start]),
        text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT,
      })
    }
  }
  hits.sort((a, b) => b.at - a.at)
  const painted: PaintedTerm[] = terms.map((term, paint) => ({ term, paint, ...(query.wholeWords ? { whole: true } : {}) }))
  return { hits, terms: painted, counts: { chat, project, conversations: conversations.size } }
}

export { MAX_HITS }
