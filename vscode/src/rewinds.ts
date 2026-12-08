/**
 * Which lines of a transcript a rewind has cut off - the plugin's TranscriptRewinds.kt. The CLI never deletes a
 * line: it writes a marker naming the last message that stays, and everything between the two is history nobody
 * is in any more.
 */
const PARENT_KEY = '{"parentUuid":'

export const uuidOf = (line: string): string | undefined => /"uuid":"([^"]+)"/.exec(line)?.[1]
export const parentOf = (line: string): string | undefined =>
  /^\{"parentUuid":(?:null|"([^"]*)")/.exec(line)?.[1] || undefined

export const cutLines = (lines: string[]): Set<number> => {
  const cut = new Set<number>()
  const markers: { index: number; leaf?: string }[] = []
  lines.forEach((line, index) => {
    if (line.includes('"rewound":true') && line.includes('"type":"last-prompt"')) {
      const leaf = /"leafUuid":"([^"]+)"/.exec(line)?.[1]
      markers.push({ index, ...(leaf ? { leaf } : {}) })
    }
  })
  if (markers.length === 0) return cut

  const position = new Map<string, number>()
  const parents: number[] = []
  const messages: number[] = []
  lines.forEach((line, index) => {
    const uuid = uuidOf(line)
    if (uuid && !position.has(uuid)) position.set(uuid, index)
    parents.push(position.get(parentOf(line) ?? '') ?? -1)
    if (line.includes('"type":"user"') || line.includes('"type":"assistant"')) messages.push(index)
  })

  markers.forEach((marker, i) => {
    const leaf = marker.leaf === undefined ? -1 : position.get(marker.leaf)
    if (leaf === undefined) return
    const ceiling = Math.min(messages.find((index) => index > leaf) ?? marker.index, marker.index)
    const next = markers[i + 1]?.index ?? lines.length
    let resumed = leaf
    for (let line = marker.index + 1; line < next; line++) {
      const from = parents[line]!
      if (from !== -1 && from >= leaf && from < ceiling) { resumed = from; break }
    }
    for (let line = resumed + 1; line < marker.index; line++) if (lines[line]!.startsWith(PARENT_KEY)) cut.add(line)
  })

  lines.forEach((_, index) => {
    const from = parents[index]!
    if (from !== -1 && from < index && cut.has(from)) cut.add(index)
  })
  return cut
}

/** The message before [message]: its uuid, null when there is none, undefined when [message] is not there. */
export const anchorBefore = (lines: string[], message: string): string | null | undefined => {
  for (const line of lines) {
    if (!line.startsWith(PARENT_KEY)) continue
    if (line.includes(`"uuid":"${message}"`) || line.includes(`"source_uuid":"${message}"`)) return parentOf(line) ?? null
  }
  return undefined
}
