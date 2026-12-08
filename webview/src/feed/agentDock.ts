import type { DetailLine, DetailNote, FeedItem, TaskItem } from './types'

/** What an agent is for, in one line: `meta` starts as that and then follows what it is doing. */
export const errandOf = (task: TaskItem): string => task.errand || task.meta || task.target

/** What it is doing this minute, or nothing before it has done anything. */
export const doingNow = (task: TaskItem): string => {
  if (task.workflow) return `${task.workflow.done}/${task.workflow.total}`
  if (task.meta && task.meta !== errandOf(task)) return task.meta
  return [...task.log].reverse().find((line) => line.text)?.text ?? ''
}

/**
 * The agents worth a row over the field: those at work, with the ones of the same request that are done already - and
 * nobody once all of them are, since their cards in the feed have it all.
 */
export const agentsAtWork = (items: FeedItem[]): TaskItem[] => {
  const asked = items.map((item) => item.kind).lastIndexOf('user')
  const tasks = items.filter((item, at): item is TaskItem => item.kind === 'task' && (item.pending || at > asked))
  return tasks.some((task) => task.pending) ? tasks : []
}

/** A piece of an agent's screen: a step it took, or words to read. */
export type AgentPiece =
  | { kind: 'step'; tool: string; target: string }
  | { kind: 'words'; text: string }
  | { kind: 'note'; note: DetailNote; bad: boolean }

export const agentPieces = (log: DetailLine[]): AgentPiece[] => {
  const pieces: AgentPiece[] = []
  let said = new Set<string>()
  for (const line of log) {
    const last = pieces.at(-1)
    const step = line.tone === 'dim' ? /^(\w+)(?:: (.+)|…)$/s.exec(line.text) : /^→ (\S+)$/.exec(line.text)
    // Its last words come twice: said by the agent whole, and then line by line as the outcome of its errand.
    if (last?.kind === 'words' && !line.note && !line.said && said.has(line.text.trim())) continue
    if (line.note) pieces.push({ kind: 'note', note: line.note, bad: line.tone === 'bad' })
    else if (step) pieces.push({ kind: 'step', tool: step[1] ?? '', target: step[2] ?? '' })
    else if (last?.kind === 'words' && !line.said) last.text += `\n${line.text}`
    else {
      const text = line.said ?? line.text
      // Of one line, only that line: bare lines of a report may repeat one another - a fence, a blank.
      said = new Set(line.said ? text.split('\n').map((one) => one.trim()).concat('') : [])
      if (!line.said && text.trim()) said.add(text.trim())
      pieces.push({ kind: 'words', text })
    }
  }
  return pieces.filter((piece) => piece.kind !== 'words' || piece.text.trim())
}
