import { Fragment, useEffect, useState, type CSSProperties, type PointerEvent } from 'react'
import { send } from '../bridge'
import { LINES, ago, hello, nextLine } from '../greeting'
import { brand } from '../host'
import type { HistoryEntry } from '../protocol'
import g from './greeting.module.css'

/**
 * The opening screens of a personal host (see Brand in host.ts): words rather than a picture. A name, a line, and under
 * them what one actually came for - a new conversation, or one of the last few. The movement is in the words and under
 * the hand: they come into focus one by one, the line is now and then another, and the page answers the pointer.
 */
const Words = ({ text, from = 0 }: { text: string; from?: number }) =>
  text.split(' ').map((word, at) => (
    <Fragment key={at}>
      {at > 0 ? ' ' : null}
      <span className={g.word} style={{ '--i': from + at } as CSSProperties}>
        {word}
      </span>
    </Fragment>
  ))

export const Greeting = ({ changing = false }: { changing?: boolean }) => {
  const [hour] = useState(() => new Date().getHours())
  const { line, leaving, turned } = useLine(changing)
  const greeting = `${hello(hour)}, ${brand()?.person ?? ''}.`

  return (
    <div className={g.greeting}>
      <p className={g.hello}>
        <Words text={greeting} />
      </p>
      <div className={g.lines}>
        {/* Every line stands here unseen, so that a longer one, when its turn comes, does not push the button down. */}
        {changing
          ? LINES.map((one) => (
              <p key={one} className={g.line} data-room="" aria-hidden="true">
                {one}
              </p>
            ))
          : null}
        <p key={line} className={g.line} data-leaving={leaving || undefined}>
          <Words text={line} from={turned ? 0 : greeting.split(' ').length} />
        </p>
      </div>
    </div>
  )
}

const LINE_MS = 5000
const LEAVE_MS = 450
/** Nobody has touched the mouse for this long: the line stays what it is, and the screen costs nothing. */
const REST_AFTER_MS = 30_000

const useLine = (changing: boolean): { line: string; leaving: boolean; turned: boolean } => {
  const [line, setLine] = useState(() => nextLine())
  const [leaving, setLeaving] = useState(false)
  const [turned, setTurned] = useState(false)

  useEffect(() => {
    if (!changing || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    let touched = Date.now()
    let swap = 0
    const touch = () => {
      touched = Date.now()
    }
    window.addEventListener('pointermove', touch)
    const turn = window.setInterval(() => {
      if (document.hidden || Date.now() - touched > REST_AFTER_MS) return
      setLeaving(true)
      swap = window.setTimeout(() => {
        setLine(nextLine())
        setLeaving(false)
        setTurned(true)
      }, LEAVE_MS)
    }, LINE_MS)
    return () => {
      window.removeEventListener('pointermove', touch)
      window.clearInterval(turn)
      window.clearTimeout(swap)
    }
  }, [changing])

  return { line, leaving, turned }
}

/** Where the pointer is over an element, for its styles. Straight to the element: a render per pixel would be waste. */
const follow = (event: PointerEvent<HTMLElement>): void => {
  const el = event.currentTarget
  const { left, top } = el.getBoundingClientRect()
  el.style.setProperty('--greeting-x', `${event.clientX - left}px`)
  el.style.setProperty('--greeting-y', `${event.clientY - top}px`)
}

const RECENT = 4

export const PersonalWelcome = ({
  history,
  newTabKey,
  onStart,
  onOpen,
}: {
  history: HistoryEntry[] | null
  newTabKey: string
  onStart: () => void
  onOpen: (entry: HistoryEntry) => void
}) => {
  // The list is the menu's, and it is read when the menu asks: here nobody has opened it yet.
  useEffect(() => send({ type: 'history' }), [])
  const now = Date.now()
  const recent = (history ?? []).slice(0, RECENT)

  return (
    <div className={g.welcome} onPointerMove={follow}>
      <div className={g.column}>
        <Greeting changing />
        <button type="button" className={g.start} onPointerMove={follow} onClick={onStart}>
          <span>New conversation</span>
          {newTabKey ? <span className={g.key}>{newTabKey}</span> : null}
        </button>
        {recent.length > 0 ? (
          <div className={g.recent}>
            {recent.map((entry, at) => (
              <button key={entry.id} type="button" className={g.entry} style={{ '--i': at } as CSSProperties} onClick={() => onOpen(entry)}>
                <span className={g.entryTitle}>{entry.title}</span>
                <span className={g.entryTime}>{ago(entry.updatedAt, now)}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}
