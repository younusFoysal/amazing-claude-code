import { useState } from 'react'
import { describeWhen } from '../feed/when'
import { useFieldHistory } from '../hooks/useFieldHistory'
import { useT } from '../i18n'
import type { HistoryEntry } from '../protocol'
import s from './sideMenu.module.css'

/** Under each folder, the folders by their latest conversation - the list comes sorted by time. */
export const byFolder = (conversations: HistoryEntry[], query: string): [string, HistoryEntry[]][] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const folders = new Map<string, HistoryEntry[]>()
  for (const entry of conversations) {
    const folder = entry.folder ?? ''
    const text = `${entry.title} ${folder}`.toLowerCase()
    if (!words.every((word) => text.includes(word))) continue
    const list = folders.get(folder)
    if (list) list.push(entry)
    else folders.set(folder, [entry])
  }
  return [...folders]
}

/**
 * The past conversations of every other project of this machine. One picked here goes on in the folder it was held
 * in - the only place Claude Code finds it from.
 */
export const MoreHistory = ({ conversations, onOpen }: { conversations: HistoryEntry[] | null; onOpen: (entry: HistoryEntry) => void }) => {
  const t = useT()
  const [query, setQuery] = useState('')
  const keys = useFieldHistory(query, setQuery)
  const groups = byFolder(conversations ?? [], query)

  return (
    <div className={`${s.screen} ${s.screenList}`}>
      <input
        className={`${s.input} ${s.historyFilter}`}
        placeholder={t.history.filter}
        aria-label={t.history.filter}
        value={query}
        autoFocus
        onChange={keys.onChange}
        onKeyDown={keys.onKeyDown}
      />

      {conversations === null ? <div className={s.screenEmpty}>{t.common.loading}</div> : null}
      {conversations && groups.length === 0 ? (
        <div className={s.screenEmpty}>{query.trim() ? t.history.noMatch : t.history.empty}</div>
      ) : null}

      {groups.map(([folder, entries]) => (
        <div key={folder}>
          <div className={s.screenGroup} data-tooltip={folder}>
            <span className={`${s.screenLabel} ${s.historyFolder}`}>{folder.split(/[\\/]/).filter(Boolean).pop()}</span>
            <span className={s.screenGroupHint}>{entries[0]?.gone ? t.history.folderGone : folder}</span>
          </div>
          {entries.map((entry) => (
            <button key={entry.id} type="button" className={s.historyRow} disabled={entry.gone} onClick={() => onOpen(entry)}>
              <span className={s.historyTitle}>{entry.title}</span>
              <span className={s.historyMeta}>
                {[describeWhen(entry.updatedAt), entry.messages > 0 ? t.history.messages(entry.messages) : ''].filter(Boolean).join(' · ')}
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>
  )
}
