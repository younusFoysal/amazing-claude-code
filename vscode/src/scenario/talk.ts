import type { Card, Json, RunItem, Scenario, Stage, StageEach } from './model'
import { MAX_STAGE_ITEMS } from './model'
import { slotsToFill } from './rules'

/**
 * Every word said to the main thread of a run and to its cards, and the reading of what it answers.
 *
 * The plugin's own words (HeadTalk.kt): each sentence is there because a run went wrong without it.
 */

interface Text { line(text?: string): void; add(text: string): void }

const build = (write: (to: Text) => void): string => {
  let text = ''
  write({ line: (one = '') => { text += `${one}\n` }, add: (one) => { text += one } })
  return text
}

const told = (line: Text['line'], said: string[]): void => {
  for (const one of said) {
    line('---')
    line(one)
  }
  line('---')
}

export const HEAD_BRIEFING =
  'You are the main thread of a scenario run in a chat panel of VS Code. ' +
    'Nobody is watching this conversation as it is written: it is read afterwards, in a timeline ' +
    'of the run. You do not do the work yourself - each step of the scenario is carried out by a ' +
    'separate Claude Code session in the same project, and you decide what to tell it and whether ' +
    'what came back is what was asked for. Answer every message with one or two sentences for the ' +
    'person, then a fenced json block holding exactly the object that message asks you for.'

export const TAKE_OVER_BRIEFING =
  'You are the main thread of a scenario run in a chat panel of VS Code, ' +
    'and for now you are finishing the work of one card yourself, because its own session could ' +
    'not. Nobody is watching this conversation as it is written. For this card you have the tools ' +
    'and the trust every card of the run has, within what the briefing allows. When the work is ' +
    'done, or cannot be, end with one or two sentences for the person, then a fenced json block ' +
    'holding exactly the object the message handing you the card asked for.'

export const CARD_BRIEFING =
  'This turn is one step of a scenario being run by a chat panel of VS Code. ' +
    'Nobody is sitting in front of this session. Another Claude session is running the ' +
    'scenario: it gave you this task, it reads your answer, and it decides whether the step is ' +
    'done - so finish by saying plainly what you did and what came of it, because that answer is ' +
    'the whole of what it sees. If you need a decision the task does not cover, ask for it: the ' +
    'main thread answers, and it answers quickly. A command you run in the background is not ' +
    'waited for: if you need what it returns, wait for it before you end your turn.'
/** How much of the reason an item was put off for its second go is told. */

export const AGAIN_CHARS = 600

/** A launch argument, so the main thread's own words are brought to its rule: one line, no quotes. */

export const cardBriefing = (again: string): string => {
 if (!again.trim()) return CARD_BRIEFING
 const reason = again.replaceAll('"', '\u201d').replaceAll("'", '\u2019').split(/\s+/).filter(Boolean).join(' ')
 const cut = reason.length <= AGAIN_CHARS ? reason : `${reason.slice(0, AGAIN_CHARS)}...`
 return `${CARD_BRIEFING} This is a second go at this task: an earlier go did not finish it, and the main thread put it off until the rest of the list was done. What the earlier go ran into: ${cut} - look at what it left behind before you start anything over.`
}

export const opening = (scenario: Scenario, projectPath: string, inputs: Record<string, string>, total: number): string => {
  const said = scenario.head.briefing.trim()
  return build(({ line, add }) => {
    line('# The run you are the main thread of')
    line()
    line('## What this run is for')
    line()
    line(said || '(Nothing was written here. Go by the steps themselves.)')
    line()
    line('## How this works')
    line()
    line(
      'The round of work is stages, and a stage holds cards. The panel walks that shape itself ' +
        'and hands you exactly one card at a time, in order. You cannot reach the others and ' +
        'you are not meant to: the timeline on the screen is what happens, and a main thread free to ' +
        'reorder it would make that picture a guess. Do not ask for a card you have not been ' +
        "handed, and do not do a card's work yourself - you have no Write and no Edit here.",
    )
    if (scenario.head.onGiveUp === 'head') {
      line()
      line(
        "One exception, and it is this scenario's choice: a card its own session could not " +
          'finish is handed to you, and then you do its work yourself before the run moves ' +
          'on. You will be told so in as many words when it happens, and not before.',
      )
    }
    line()
    line('For each card you will be asked, in this order:')
    line()
    line('1. **What to put in its slots** - from what the cards before it found out.')
    line('2. **What to do about a question it stopped on**, if it stops on one.')
    line('3. **Whether it is done**, once its turn is over, judged against its definition of done.')
    line()
    const lists = scenario.stages.filter((one) => one.each)
    if (lists.length > 0) {
      line(
        `${stageNames(lists)} ${lists.length === 1 ? 'runs' : 'run'} once for each item of a ` +
          'list rather than a set number of times. As such a stage begins, before any of its ' +
          'cards, you will be asked one thing more: the list itself, once. The panel then gives ' +
          'the stage exactly one pass per item and writes each item into its pass, so the ' +
          'person can see how many there are and which one is going.',
      )
      line()
    }
    line(
      'Every message ends by naming the json object it wants back. Answer with one or two ' +
        'sentences first - those are shown to the person in the timeline, so say what you ' +
        'decided and why, not what you are about to do - and then the object in a ```json ' +
        'fence. Nothing else.',
    )
    line()
    line('## This run')
    line()
    line(`- Project folder: ${projectPath}`)
    line(
      lists.length === 0
        ? `- Cards to get through: ${total}`
        : `- Cards to get through: ${total} for now, counting one pass of every stage that runs per ` +
          'item - the count grows by its list once you have given it',
    )
    line()
    if (scenario.inputs.length > 0) {
      line(
        'What the person answered before pressing play. These are already written into the ' +
          'card prompts, so this is for your understanding rather than for pasting:',
      )
      line()
      for (const input of scenario.inputs) {
        line(`- ${input.name}: ${(inputs[input.name] ?? '') || '(left empty)'}`)
      }
      line()
    }
    add('Say you have read this, and answer with `{"ready": true}`.')
  })
}

const stageNames = (stages: Stage[]): string => stages.map((one) => `The stage "${one.title || 'Untitled'}"`).join(' and ')

export const listRequest = (stage: Stage, each: StageEach, number: number, stages: number, prompts: [Card, string][]): string =>
  build(({ line, add }) => {
    line(`# Stage ${number} of ${stages} - ${stage.title || 'Untitled'}: its list`)
    line()
    line(
      'This stage runs once for each item of a list, and the list is yours to give - now, once, before ' +
        'any of its cards starts. Each item becomes a pass of its own: its cards run in fresh ' +
        `sessions, with \`[[${each.name}]]\` in their prompts replaced by the item's value. The screen ` +
        'draws one row per item, so give every item that belongs on the list and nothing else, in ' +
        'the order the passes should run.',
    )
    line()
    line('## What the list is')
    line()
    line(each.description.trim() || '(Nothing was written. Go by the cards themselves.)')
    line()
    line('## What every pass runs')
    line()
    for (const [card, prompt] of prompts) {
      line(`**${card.title || 'Untitled'}**`)
      line()
      line('```')
      line(prompt)
      line('```')
      line()
    }
    line('---')
    line()
    line(
      'An empty list is an answer too: the stage is then skipped and the run goes on past it. A stage ' +
        `takes at most ${MAX_STAGE_ITEMS} items, and a longer list ends the run rather than being cut ` +
        'short - so do not shorten one to fit, and do not pad one either.',
    )
    add(
      'Answer with `{"items": [{"label": "...", "value": "..."}]}`. `value` is written into the ' +
        'prompts exactly as it stands - give a link, a path or a name, not a sentence about one. ' +
        '`label` is what the screen calls the item: a few words a person recognises it by.',
    )
  })

export const handover = ({ stage, card, index, total, pass, passes, prompt, retries, handsOver = false, item }: {
  stage: Stage; card: Card; index: number; total: number; pass: number; passes: number; prompt: string; retries: number; handsOver?: boolean; item?: RunItem | null
}): string => {
  const slots = slotsToFill(stage, card)
  const each = stage.each
  return build(({ line, add }) => {
    line(`# Card ${index} of ${total} - ${card.title || 'Untitled'}`)
    line()
    if (item?.again) line(`Stage ${stage.title}, a second go at item ${item.index} of ${item.count}: ${item.label}.`)
    else if (item) line(`Stage ${stage.title}, item ${item.index} of ${item.count}: ${item.label}.`)
    else if (passes > 1) line(`Stage ${stage.title}, pass ${pass} of ${passes}.`)
    else line(`Stage ${stage.title}.`)
    if (item && item.again.length > 0) {
      line()
      line(
        'You put this item off after its first go, until the rest of the list was done. What you ' +
          `said then: ${item.again}. Its session is told the same in its own briefing, so tell ` +
          'it only what has changed since.',
      )
    } else if (item && item.index > 1) {
      line()
      line(
        'Every item of the list is a pass of its own, in fresh sessions: the cards of the items ' +
          'before it have already run, and this session remembers nothing of them - tell it what ' +
          'it needs through its slots.',
      )
    } else if (!item && passes > 1 && pass > 1) {
      line()
      line(
        'This stage is going round again. The cards of an earlier pass have already run; this ' +
          'is a fresh session of the same card, so it remembers nothing of them - tell it ' +
          'what it needs through its slots.',
      )
    }
    line()
    line('## What its session will be told')
    line()
    line('```')
    line(prompt)
    line('```')
    line()
    if (item && each) {
      line(`\`[[${each.name}]]\` is this pass's item, and the panel has written it in: ${item.value}`)
      line()
    }
    if (slots.length === 0) {
      line('## Slots')
      line()
      line(
        item
          ? 'There are none for you to fill. Answer with an empty object for `slots`.'
          : 'This card declares none. Answer with an empty object for `slots`.',
      )
    } else {
      line('## Slots you must fill')
      line()
      line(
        'Each appears in the prompt above as `[[name]]` and is replaced by what you give it, ' +
          'exactly as it stands. Give a path, not a sentence about a path.',
      )
      line()
      line(
        'Never answer with an empty value. When nothing has happened for a slot yet - a first ' +
          'pass, a stage that found nothing - say that in words, in the language of the card.',
      )
      line()
      for (const slot of slots) {
        const description = slot.description.trim() || '(used in the prompt but never described)'
        line(`- **${slot.name}** - ${description}`)
      }
    }
    line()
    line('## Definition of done')
    line()
    line(
      card.dod.trim() || (
        '(Nothing written. The turn ending without an error is enough - unless what comes back ' +
          'plainly contradicts the prompt.)'),
    )
    if (card.after.trim()) {
      line()
      line('## After the card')
      line()
      line(card.after.trim())
    }
    line()
    line('---')
    line()
    line(
      `You will be able to send this card back to work at most ${retries} time(s) once it has ` +
        'answered.',
    )
    if (handsOver) {
      line(
        'If it still cannot finish, its work comes to you: you will finish it yourself before ' +
          'the run moves on.',
      )
    }
    add('Answer with `{"slots": {}}` - a value for every slot named above, by name.')
  })
}

export const verdictRequest = ({ card, endings, ok, nudgesLeft, handsOver = false, waited = false, overdue = false, putOff = false }: {
  card: Card; endings: string[]; ok: boolean; nudgesLeft: number; handsOver?: boolean; waited?: boolean; overdue?: boolean; putOff?: boolean
}): string => build(({ line, add }) => {
  line(
    ok
      ? "The card's turn is over. This is what it said:"
      : "The card's turn ended badly. This is what came back:",
  )
  line()
  const said = endings.filter((one) => one.trim())
  if (waited && overdue) {
    line(
      'It ended a turn while helpers it had started in the background were still at work, and ' +
        'their reports set it going again. The panel stopped waiting before all of them had ' +
        'reported: a command one of them had started was still running after half an hour, so ' +
        'its report has not come. What it said at every ending is here, in order, and the last ' +
        'may be the card still waiting rather than its report. Any other ending before the last ' +
        'is one a hook of the project sent it back to work from.',
    )
    line()
  } else if (waited) {
    line(
      'It ended a turn while helpers it had started in the background were still at work. Their ' +
        'reports set it going again, and the panel waited until every one of them had reported ' +
        'before asking you, so what it said at every ending is here, in order. Any other ending ' +
        'before the last is one a hook of the project sent it back to work from. Read them ' +
        'together: the last is where it finally stopped, and it usually holds the report.',
    )
    line()
  } else if (said.length > 1) {
    line(
      `It meant to end its turn ${said.length} times. Each time but the last, a hook of the project ` +
        'sent it back to work, so what it said at every ending is here, in order. Read them ' +
        'together: the report is usually the first, and the last is only what it did after the hook.',
    )
    line()
  }
  said.forEach((ending, index) => {
    line(said.length > 1 ? `--- ending ${index + 1} of ${said.length}` : '---')
    line(ending)
  })
  if (said.length === 0) {
    line('---')
    line('(it said nothing at all)')
  }
  line('---')
  line()
  line('Judge it against its definition of done:')
  line()
  line(card.dod.trim() || '(nothing written - the turn ending without an error is enough)')
  if (card.after.trim()) {
    line()
    line(`And do what the card's "after the card" line asks, if you can do it by looking:`)
    line()
    line(card.after.trim())
  }
  line()
  line('Answer with one of these:')
  line()
  line(
    '- `{"done": true, "reason": "...", "handoff": "..."}` - it is finished. `handoff` is ' +
      'what the cards after this one need: the path it wrote, the number it found, the decision ' +
      'it took. That is the only thing that travels forward, so write it out rather than ' +
      'referring to it.',
  )
  if (nudgesLeft > 0) {
    line(
      '- `{"retry": "..."}` - send it back to work. `retry` is said into the same session, ' +
        'which remembers everything it already did, so say exactly what is missing and do not ' +
        `repeat the task at it. ${nudgesLeft} go(es) left.`,
    )
  }
  if (putOff) {
    line(
      '- `{"later": "..."}` - it could not get its item done now, for a reason that may pass: a ' +
        'service that would not let it in, something an item later in the list has to finish first. ' +
        'The item gets one more go, in fresh sessions, once the rest of the list is done, and the run ' +
        'goes on meanwhile. `later` is what that go is told about this one: what it ran into, and ' +
        'what it left behind. Once per item - a second go is done or not.',
    )
  }
  if (handsOver) {
    line(
      '- `{"done": false, "reason": "..."}` - its session cannot finish it. This scenario hands ' +
        'the work to you next: you will be asked to finish it yourself, with the tools every card ' +
        'has, before the run moves on.',
    )
    add(
      '- `{"done": false, "stop": true, "reason": "..."}` - it stopped where the briefing says ' +
        'nobody but a person may go on. The run stops here, and nobody takes the card over.',
    )
    return
  }
  add(
    '- `{"done": false, "reason": "..."}` - give up on it. The run stops here, because ' +
      'everything after this card was written on the assumption that it happened.',
  )
})

export const takeOverRequest = (card: Card, prompt: string, why: string, said: string | undefined, transcript: string | undefined): string => build(({ line, add }) => {
  line('# You are finishing this card yourself')
  line()
  line(`The card "${card.title || 'Untitled'}" did not get to its definition of done: ${why || 'it said nothing about why'}`)
  line()
  line(
    'Its session is closed. This scenario hands such a card to you rather than ending the run, so from ' +
      'this message until you answer with the object below, you do its work yourself. For this card ' +
      'only, the rule that the main thread never writes to disk is lifted: you have the tools and the ' +
      'trust every card of this run has, and you edit files, run commands and commit exactly as the ' +
      'card would have.',
  )
  line()
  line(
    'Do not start the card over. What it has done so far is on the disk - look at it first (git status, ' +
      'git log, the files it wrote) and carry on from the first thing that is not done.',
  )
  if (said === undefined) {
    line('What it said last is in the message that asked you for your verdict.')
  } else {
    line()
    line('What it was saying when it stopped:')
    line()
    line('---')
    line(said || '(nothing at all)')
    line('---')
  }
  if (transcript) {
    line()
    line(`Its whole conversation, every tool call included, is in ${transcript} - read it if what it did is not clear from the disk.`)
  }
  line()
  line('## What its session was told')
  line()
  line('```')
  line(prompt)
  line('```')
  line()
  line('## Its definition of done')
  line()
  line(card.dod.trim() || '(nothing written - the work the prompt asks for being done is enough)')
  line()
  line(
    'The briefing still holds. Where it names a stop that is not yours to get past, that stays a stop ' +
      'for you as well: answer that it is not done at once, with the reason, and change nothing.',
  )
  line()
  line(
    'Finish within this turn. Whatever you start - a build, a check, a wait for CI - wait for it here ' +
      'with a blocking call rather than in the background: the moment your turn ends, what you said ' +
      'is read as your answer.',
  )
  line()
  line('When you are finished, say in one or two sentences what you did, then answer with one of these:')
  line()
  line(
    '- `{"done": true, "reason": "...", "handoff": "..."}` - it is finished. `handoff` is what ' +
      'the cards after this one need, written out rather than referred to.',
  )
  line('- `{"done": false, "reason": "..."}` - you could not finish it either. The run stops here.')
  line()
  add(
    'Once you have answered you are the main thread again: the next card goes to a session of its own, ' +
      "and you no longer do a card's work yourself.",
  )
})

export const TAKE_OVER_CARRY_ON =
  'Carry on from where you stopped, and end with the object the message handing you this card asked for.'

export const questionRequest = (title: string, tool: string, detail: string, options: string[]): string => build(({ line, add }) => {
  line('The card has stopped and is waiting for an answer. Its turn is still open - one answer carries it on.')
  line()
  line(`It wants: ${title || tool}`)
  line(`Tool: ${tool}`)
  if (options.length > 0) line(`The answers it offered: ${options.join(' / ')}`)
  line()
  line('What it asked with:')
  line('```json')
  line(detail)
  line('```')
  line()
  line(
    'Decide the way the person who wrote this run would have: the briefing is what they told you, ' +
      'and the card is what they asked for. Refuse what goes past either, and say why - the ' +
      'refusal is read by the card and it will work around it.',
  )
  line()
  add('Answer with `{"allow": true|false, "answer": "..."}`.')
})

export const anotherPassRequest = (stage: Stage, pass: number, passes: number): string => build(({ line, add }) => {
  line(`Pass ${pass} of the stage "${stage.title}" is finished, and this stage runs again only while it is worth running - up to ${passes} passes.`)
  line()
  line(
    'Another pass runs the same cards again in fresh sessions. Ask for one only if there is work ' +
      "left that another pass would actually do; a pass that finds nothing costs a person's " +
      'subscription and their time.',
  )
  line()
  add('Answer with `{"again": true|false, "reason": "..."}`.')
})

export const toldRequest = (said: string[], situation: string, toCard: boolean): string => build(({ line, add }) => {
  line('# The person running this scenario has written to you')
  line()
  line(situation)
  line()
  line(said.length > 1 ? 'They wrote, in this order:' : 'They wrote:')
  line()
  told(line, said)
  line()
  line(
    'This is a conversation, not a question about a card: answer them in a few sentences, and they read ' +
      "your answer in the run's timeline as your reply. What they ask of you stands for the rest of the " +
      'run - the slots you fill, the verdicts you give - until they take it back, so say plainly what ' +
      'you will do differently because of it. You can look at the project to answer them. What you ' +
      'cannot do is reach a card you have not been handed, or change the order of the run; if they ask ' +
      'for that, say so - pausing and stopping the run are their own buttons.',
  )
  line()
  if (toCard) {
    line(
      'If part of it is for the card on the board, you can pass it on: its session reads your words ' +
        'between two of its own steps, as coming from the main thread. Pass on only what the card ' +
        'needs, in the words it needs them in.',
    )
    line()
    add('End with `{"toCard": "..."}` holding the words for the card, or `{}` when there is nothing to pass on.')
  } else {
    add('End with `{}`.')
  }
})

export const withTold = (said: string[], question: string): string => build(({ line, add }) => {
  line(
    said.length > 1
      ? 'Before the message below: the person running this scenario wrote to you while you were busy, in this order.'
      : 'Before the message below: the person running this scenario wrote to you while you were busy.',
  )
  line()
  told(line, said)
  line()
  line(
    'What they ask of you stands for the rest of the run, until they take it back. Answer them in the ' +
      'sentences that go with your answer below - those are what they read in the timeline - and then ' +
      'answer the message below exactly as it asks.',
  )
  line()
  line('---')
  line()
  add(question)
})

export const toldMidWork = (said: string[]): string => build(({ line, add }) => {
  line('The person running this scenario has written to you while you are finishing this card:')
  line()
  told(line, said)
  line()
  add(
    'Take it into the work, and carry on. When you are finished, end the way the message handing you the ' +
      'card asked for, and say in your sentences what you did about this.',
  )
})

export const relayed = (words: string): string =>
  `A word from the main thread, which the person running this scenario asked it to pass on to you:\n\n${words}`

export const NO_OBJECT =
  'Your answer had no json object in it, so the panel has nothing to act on and the run cannot move. ' +
    'Answer again now, with the object the previous message asked for and nothing else.'

export interface Reply { words: string; body: Json | undefined }

/** Several endings of one turn: the object is in the last of them that has one (see TurnEndings). */

export const readReply = (endings: string[]): Reply =>
  endings.map(readText).findLast((one) => one.body) ?? readText(endings.join('\n\n'))

export const readText = (text: string): Reply => {
  const span = lastObject(text)
  if (!span) return { words: tidy(text), body: undefined }
  try {
    return { words: tidy(text.slice(0, span[0])), body: JSON.parse(text.slice(span[0], span[1])) }
  } catch {
    return { words: tidy(text), body: undefined }
  }
}

const tidy = (words: string): string => words.trim().replace(/```(json|JSON)?$/, '').trim()

/** The last top-level object in the text, so that one quoted in the sentences before it is not taken for the answer. */

const lastObject = (text: string): [number, number] | undefined => {
  let depth = 0, start = -1, inString = false, escaped = false
  let last: [number, number] | undefined
  for (let at = 0; at < text.length; at++) {
    const character = text[at]
    if (escaped) escaped = false
    else if (inString && character === '\\') escaped = true
    else if (character === '"') inString = !inString
    else if (inString) continue
    else if (character === '{') {
      if (depth === 0) start = at
      depth++
    } else if (character === '}') {
      depth--
      if (depth === 0 && start >= 0) last = [start, at + 1]
      if (depth < 0) depth = 0
    }
  }
  return last
}

/** A model's object is any shape at all: a field of the wrong one is a field nobody said, never a throw. */

export const said = (body: Json, name: string): string => {
  const value = body[name]
  return typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}

export const flag = (body: Json, name: string): boolean | undefined => {
  const value = body[name]
  if (typeof value === 'boolean') return value
  const word = typeof value === 'string' ? value.toLowerCase() : ''
  return word === 'true' || word === 'yes' ? true : word === 'false' || word === 'no' ? false : undefined
}
