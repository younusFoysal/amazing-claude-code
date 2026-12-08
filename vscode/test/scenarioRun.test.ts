import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Feature, HubAccess } from '../src/feature'
import type { Json } from '../src/platform'
import { scenarios } from '../src/scenario'
import { scenarioOf } from '../src/scenario/model'

/**
 * Whole runs against a stand-in for the CLI. The head answers everything with one object; a card does what its
 * prompt says: ASK puts a question, SLOW works until it is interrupted, FAIL is judged not done.
 */
const CLI = `
const { appendFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')
const args = process.argv.slice(2)
const head = args[args.indexOf('--append-system-prompt') + 1].includes('main thread of a scenario run')
const id = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : require('node:crypto').randomUUID()
const say = (event) => process.stdout.write(JSON.stringify({ session_id: id, ...event }) + '\\n')
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ start: head ? 'head' : 'card', args }) + '\\n')
const end = (text) => { say({ type: 'assistant', message: { id: 'm' + Math.random(), content: [{ type: 'text', text }] } }); say({ type: 'result', result: text, total_cost_usd: 0.5, usage: { input_tokens: 10 } }) }
let buffer = '', open = false
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\\n'); buffer = lines.pop()
  for (const line of lines) take(JSON.parse(line))
})
process.stdin.on('end', () => process.exit())
const take = (message) => {
  if (message.type === 'control_request') {
    say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {} } })
    if (message.request.subtype === 'interrupt' && open) { open = false; setTimeout(() => say({ type: 'result', subtype: 'error_during_execution', is_error: true }), 150) }
    return
  }
  if (message.type === 'control_response') {
    const answer = message.response.response
    return end('The answer was ' + JSON.stringify(answer.updatedInput ? answer.updatedInput.answers || 'allowed' : 'refused'))
  }
  const text = message.message.content.map((block) => block.text).join('')
  appendFileSync(process.env.FAKE_LOG, JSON.stringify({ to: head ? 'head' : 'card', text }) + '\\n')
  say({ type: 'system', subtype: 'init' })
  if (head) return end('Fine.\\n\\n\`\`\`json\\n' + JSON.stringify({ slots: { x: 'filled' }, done: !text.includes('It failed'), allow: true, answer: 'beta', handoff: 'h' }) + '\\n\`\`\`')
  if (text.startsWith('Carry on')) return end('Carried on.')
  if (text.includes('SLOW')) { open = true; return say({ type: 'assistant', message: { id: 'w', content: [{ type: 'text', text: 'Working' }] } }) }
  if (text.includes('ASK')) return say({ type: 'control_request', request_id: 'q1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', options: [{ label: 'alpha' }, { label: 'beta' }] }] } } })
  end(text.includes('FAIL') ? 'It failed' : 'Did ' + text)
}
`

let root = '', cwd = ''
let sent: Json[] = []
let desk: Feature
const env = { ...process.env }
const open: Feature[] = []

const start = (): Feature => {
  const hub: HubAccess = {
    at: { cwd, log: () => {}, getState: () => undefined, notify: (text: string) => sent.push({ type: 'notice', text }) } as unknown as HubAccess['at'],
    executable: () => ({ path: 'node', command: process.execPath, prefix: [join(root, 'cli.cjs')] }),
    tabs: () => [], activeTab: () => '', settingSources: () => '', bypassAllowed: () => false,
    send: (message) => { sent.push(message) }, sendProject: (message) => { sent.push(message) }, projectMessages: () => new Map(), receive: async () => {},
  }
  const made = scenarios(hub)
  open.push(made)
  return made
}
const handle = (message: Json): void => { void desk.handle!(message as never) }
const until = async <T>(read: () => T | undefined | false, ms = 8000): Promise<T> => {
  for (const end = Date.now() + ms; ;) {
    const found = read()
    if (found) return found
    if (Date.now() > end) throw new Error(`not in time: ${read}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
const run = (id?: string): Json | undefined => sent.findLast((one) => one['type'] === 'scenarioRun' && (!id || one['run'].id === id))?.['run']
const log = (): Json[] => readFileSync(join(root, 'log'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
const record = (over: { head?: Json; cards: string[]; each?: Json }): void => {
  const scenario = scenarioOf({
    id: 's1', name: 'Round', head: { retries: 0, ...over.head },
    stages: over.cards.map((prompt, at) => ({ id: `st${at}`, title: `S${at}`, cards: [{ id: `c${at}`, title: `C${at}`, prompt, slots: prompt.includes('[[x]]') ? [{ id: 'x', name: 'x', description: 'x' }] : [] }] })),
  }, 'project')
  handle({ type: 'scenarioSave', scenario, scope: 'project' })
}
const go = (): void => handle({ type: 'scenarioRun', id: 's1', scope: 'project', inputs: {} })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'scenario-run-')))
  cwd = join(root, 'proj')
  mkdirSync(cwd)
  writeFileSync(join(root, 'cli.cjs'), CLI)
  writeFileSync(join(root, 'log'), '')
  Object.assign(process.env, { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, '.claude'), FAKE_LOG: join(root, 'log') })
  sent = []
  desk = start()
})
afterEach(async () => {
  open.splice(0).forEach((one) => one.dispose?.())
  process.env = { ...env }
  await new Promise((resolve) => setTimeout(resolve, 100))
  rmSync(root, { recursive: true, force: true })
})

describe('a run', () => {
  it('walks its stages, filling slots, with a head that cannot write', async () => {
    record({ cards: ['one', 'two [[x]]'], head: { permissionMode: 'bypassPermissions' } })
    go()
    const ended = await until(() => run()?.['state'] === 'done' && run())
    expect(ended['steps'].map((step: Json) => [step['state'], step['summary'], step['handoff']])).toEqual([['done', 'Did one', 'h'], ['done', 'Did two filled', 'h']])
    expect(ended['tokens']).toBeGreaterThan(0)
    const [head, card] = [log().find((one) => one['start'] === 'head')!['args'], log().find((one) => one['start'] === 'card')!['args']]
    expect(head[head.indexOf('--permission-mode') + 1]).toBe('default')
    expect(head[head.indexOf('--disallowedTools') + 1]).toContain('Write')
    expect(head).not.toContain('--allow-dangerously-skip-permissions')
    // The scenario asks for more trust than the person has switched on.
    expect(card[card.indexOf('--permission-mode') + 1]).toBe('default')
    for (const arg of [...head, ...card]) expect(arg).not.toMatch(/["\n]/)
  })

  it('answers a question by the head, or stands on it until the person does', async () => {
    record({ cards: ['ASK'] })
    go()
    expect((await until(() => run()?.['state'] === 'done' && run()))['steps'][0].summary).toContain('"Which?":"beta"')
    sent = []
    record({ cards: ['ASK'], head: { onQuestion: 'stop' } })
    go()
    const blocked = await until(() => run()?.['state'] === 'blocked' && run())
    expect(blocked['question']).toMatchObject({ title: 'Which?', options: ['alpha', 'beta'] })
    expect(sent.some((one) => one['type'] === 'notice' && one['text'].includes('Which?'))).toBe(true)
    handle({ type: 'scenarioAnswer', runId: blocked['id'], allow: true, text: 'alpha' })
    expect((await until(() => run()?.['state'] === 'done' && run()))['steps'][0].summary).toContain('"Which?":"alpha"')
  })

  it('pauses in the middle of a card and carries on in the same conversation', async () => {
    record({ cards: ['SLOW'] })
    go()
    const working = await until(() => run()?.['steps'][0]?.conversationId && run()!['steps'][0].state === 'running' && run())
    handle({ type: 'scenarioPause', runId: working['id'] })
    // At once, with the interrupted turn still closing: its end must not be taken for the card's.
    handle({ type: 'scenarioResume', runId: working['id'] })
    const ended = await until(() => run()?.['state'] === 'done' && run())
    expect(ended['steps'][0]).toMatchObject({ summary: 'Carried on.', conversationId: working['steps'][0].conversationId })
  })

  it('tells the head what the person says, while a card works', async () => {
    record({ cards: ['SLOW'] })
    go()
    const working = await until(() => run()?.['steps'][0]?.conversationId && run())
    handle({ type: 'scenarioTell', runId: working['id'], text: 'Mind the tests.' })
    const answered = await until(() => run()?.['notes'].some((note: Json) => note['who'] === 'person' && note['deliveredAt'] > 0) && !run()!['answering'] && run())
    expect(answered['state']).toBe('running')
    expect(log().some((one) => one['to'] === 'head' && one['text'].includes('Mind the tests.'))).toBe(true)
    handle({ type: 'scenarioStop', runId: working['id'] })
    expect((await until(() => run()?.['state'] === 'stopped' && run()))['steps'][0].state).toBe('failed')
    handle({ type: 'scenarioTell', runId: working['id'], text: 'Late.' })
    expect(sent.at(-1)).toMatchObject({ type: 'scenarioOutcome', code: 'runOver' })
  })

  it('is closed by the window going, and continued in the next one', async () => {
    record({ cards: ['one', 'SLOW'] })
    go()
    const working = await until(() => run()?.['steps'][1]?.conversationId && run())
    desk.dispose!()
    desk = start()
    sent = []
    desk.attached!()
    expect(sent.find((one) => one['type'] === 'scenarios')!['runs'][0]).toMatchObject({ id: working['id'], state: 'stopped', done: 1 })
    handle({ type: 'scenarioContinue', runId: working['id'] })
    const ended = await until(() => run()?.['state'] === 'done' && run())
    expect(ended['steps'].map((step: Json) => step['summary'])).toEqual(['Did one', 'Carried on.'])
    expect(ended['headConversationId']).toBe(working['headConversationId'])
  })

  it('queues behind another, and the queue stops on a failure', async () => {
    record({ cards: ['one'] })
    go()
    handle({ type: 'scenarioQueue', id: 's1', scope: 'project', inputs: {}, afterSuccess: true })
    expect(sent.findLast((one) => one['type'] === 'scenarioQueue')!['queue'].waiting).toHaveLength(1)
    await until(() => sent.filter((one) => one['type'] === 'scenarioRun' && one['run'].state === 'done').length === 2)
    expect(new Set(sent.filter((one) => one['type'] === 'scenarioStarted').map((one) => one['runId'])).size).toBe(2)
    record({ cards: ['FAIL'] })
    go()
    handle({ type: 'scenarioQueue', id: 's1', scope: 'project', inputs: {}, afterSuccess: true })
    const held = await until(() => { const queue = sent.findLast((one) => one['type'] === 'scenarioQueue')!['queue']; return queue.held && queue })
    expect(held).toMatchObject({ heldWhy: 'failed', waiting: [{ scenarioId: 's1' }] })
  })

  it('lets the head finish what a card could not', async () => {
    record({ cards: ['FAIL'], head: { onGiveUp: 'head', permissionMode: 'acceptEdits' } })
    go()
    const ended = await until(() => run()?.['state'] === 'done' && run())
    expect(ended['steps'][0]).toMatchObject({ state: 'done', verdict: 'done' })
    expect(ended['steps'][0].takeOver).toBeTruthy()
    const heads = log().filter((one) => one['start'] === 'head').map(({ args }) => [args[args.indexOf('--permission-mode') + 1], args.includes('--disallowedTools')])
    expect(heads).toContainEqual(['acceptEdits', false])
  })
})
