import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { agentPieces, doingNow, errandOf } from '../feed/agentDock'
import { parseParagraphs } from '../feed/markdown'
import type { BackgroundTask, TaskItem } from '../feed/types'
import { useT } from '../i18n'
import type { Dict } from '../i18n/en'
import { Chevron } from './Chevron'
import { Markdown } from './items/Markdown'
import { noteText } from './items/ToolCard'
import { WorkflowRun } from './items/WorkflowRun'
import s from './agents.module.css'

type Stop = (task: { id: string; title: string; subject: string }) => void

const stateOf = (task: TaskItem, waiting: boolean): string =>
  task.pending ? (waiting ? 'waiting' : 'running') : task.outcome === 'failed' || task.outcome === 'stopped' ? task.outcome : 'done'

const stateWords = (t: Dict, task: TaskItem, waiting: boolean): string => {
  const state = stateOf(task, waiting)
  if (state === 'waiting') return t.stream.waitingForYou
  return state === 'done' || state === 'failed' || state === 'stopped' ? t.agents[state] : doingNow(task) || t.agents.starting
}

const Mark = ({ state }: { state: string }) => <span className={s.mark} data-state={state} aria-hidden="true" />

const StopButton = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" className={s.stop} data-tooltip={label} aria-label={label} onClick={onClick}>
    <svg viewBox="0 0 10 10" aria-hidden="true">
      <path d="M2 2l6 6M8 2l-6 6" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  </button>
)

interface AgentDockProps {
  agents: TaskItem[]
  commands: BackgroundTask[]
  waiting: ReadonlySet<string>
  active: string
  onPick: (id: string) => void
  onStop: Stop
}

/**
 * Who is at work besides the conversation itself, over the field of a personal host: what each was sent for and what it
 * does this minute. It stands in place of the chips under the header (see StreamSwitcher), and a row opens AgentScreen.
 */
export const AgentDock = ({ agents, commands, waiting, active, onPick, onStop }: AgentDockProps) => {
  const t = useT()
  const [open, setOpen] = useState(true)
  if (agents.length === 0 && commands.length === 0) return null

  const working = agents.filter((task) => task.pending).length
  const title = [working > 0 ? t.agents.running(working) : '', commands.length > 0 ? t.agents.commands(commands.length) : '']

  return (
    <div className={s.dock}>
      <button type="button" className={s.head} aria-expanded={open} onClick={() => setOpen(!open)}>
        <Mark state="running" />
        <span className={s.title}>{title.filter(Boolean).join(' · ')}</span>
        <Chevron className={`${s.caret} ${open ? '' : s.caretUp}`} />
      </button>

      {open ? (
        <div className={s.list}>
          {agents.map((task) => (
            <div key={task.id} className={`${s.row} ${task.id === active ? s.rowActive : ''}`}>
              <button type="button" className={s.open} onClick={() => onPick(task.id === active ? 'main' : task.id)}>
                <Mark state={stateOf(task, waiting.has(task.id))} />
                <span className={s.words}>
                  <span className={s.errand}>{errandOf(task)}</span>
                  <span className={s.doing}>{stateWords(t, task, waiting.has(task.id))}</span>
                </span>
                <span className={s.time}>{task.duration}</span>
                <Chevron className={s.go} />
              </button>
              {task.pending && task.taskId ? (
                <StopButton
                  label={t.chrome.streams.stopAgent}
                  onClick={() => onStop({ id: task.taskId as string, title: t.chrome.streams.stopAgentTitle, subject: errandOf(task) })}
                />
              ) : (
                <span className={s.noStop} />
              )}
            </div>
          ))}

          {commands.map((task) => (
            <div key={task.id} className={s.row}>
              <div className={s.open} data-tooltip={task.command || undefined} data-tooltip-at="top">
                <Mark state="running" />
                <span className={s.words}>
                  <span className={s.errand}>{task.description || task.label}</span>
                  <span className={s.doing}>{task.label}</span>
                </span>
                <span className={s.time}>{task.duration}</span>
              </div>
              <StopButton
                label={t.chrome.streams.stopCommand}
                onClick={() => onStop({ id: task.id, title: t.chrome.streams.stopCommandTitle, subject: task.description || task.label })}
              />
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

interface AgentScreenProps {
  item: TaskItem
  waiting: boolean
  onBack: () => void
  onStop: Stop
  onOpenLink: (url: string) => void
}

const Words = ({ text, onOpenLink }: { text: string; onOpenLink: (url: string) => void }) => {
  const paragraphs = useMemo(() => parseParagraphs(text), [text])
  return (
    <div className={s.said}>
      <Markdown paragraphs={paragraphs} onOpenLink={onOpenLink} />
    </div>
  )
}

/** One agent in place of the conversation: its errand, the steps as it takes them, and what it says. */
export const AgentScreen = ({ item, waiting, onBack, onStop, onOpenLink }: AgentScreenProps) => {
  const t = useT()
  const [whole, setWhole] = useState(false)
  const body = useRef<HTMLDivElement | null>(null)
  /** At the end until the reader scrolls away from it, and again once they come back. */
  const follow = useRef(true)
  const pieces = useMemo(() => agentPieces(item.log), [item.log])

  useLayoutEffect(() => {
    follow.current = true
    setWhole(false)
  }, [item.id])

  useLayoutEffect(() => {
    const element = body.current
    if (element && follow.current) element.scrollTop = element.scrollHeight
  }, [item.id, item.log, item.workflow])

  // In the capture phase: the panel's own Escape would stop the turn (see WorkflowAgentView). Whatever stands over the
  // panel - a menu, a question before a stop - keeps its own.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.key !== 'Escape' || document.querySelector('[role="dialog"], [role="menu"], [aria-modal="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      onBack()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onBack])

  const state = stateOf(item, waiting)

  return (
    <div className={s.screen}>
      <div className={s.screenHead}>
        <button type="button" className={s.back} onClick={onBack} data-tooltip={t.agents.back} aria-label={t.agents.back}>
          <Chevron className={s.backIcon} />
        </button>
        <span className={s.words}>
          <span className={s.errand}>{errandOf(item)}</span>
          <span className={s.doing}>
            {[item.target, item.pending ? (waiting ? t.stream.waitingForYou : '') : t.agents[state as 'done'], item.duration].filter(Boolean).join(' · ')}
          </span>
        </span>
        <Mark state={state} />
        {item.pending && item.taskId ? (
          <StopButton
            label={t.chrome.streams.stopAgent}
            onClick={() => onStop({ id: item.taskId as string, title: t.chrome.streams.stopAgentTitle, subject: errandOf(item) })}
          />
        ) : null}
      </div>

      <div
        className={s.screenBody}
        ref={body}
        onScroll={({ currentTarget: at }) => (follow.current = at.scrollHeight - at.scrollTop - at.clientHeight < 40)}
      >
        {item.prompt ? (
          <button type="button" className={`${s.prompt} ${whole ? s.promptWhole : ''}`} aria-expanded={whole} onClick={() => setWhole(!whole)}>
            <span>{item.prompt}</span>
          </button>
        ) : null}

        {item.workflow ? <WorkflowRun run={item.workflow} id={item.id} live={item.pending} /> : null}

        {pieces.map((piece, at) =>
          piece.kind === 'step' ? (
            <div key={at} className={s.step}>
              <span className={s.tool}>{piece.tool}</span>
              <span className={s.target}>{piece.target}</span>
            </div>
          ) : piece.kind === 'note' ? (
            <div key={at} className={`${s.note} ${piece.bad ? s.noteBad : ''}`}>{noteText(t, piece.note, 'task')}</div>
          ) : (
            <Words key={at} text={piece.text} onOpenLink={onOpenLink} />
          ),
        )}

        {item.pending ? <div className={s.now}>{stateWords(t, item, waiting)}</div> : null}
      </div>
    </div>
  )
}
