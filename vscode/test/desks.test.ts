import { expect, it } from 'vitest'
import { hitsIn, stepOf } from '../src/aiSearch'
import { command, parse, settingsOf } from '../src/claudeConfig'

const entries = parse('Usage: /config key=value\n  theme=dark|light\n  autoCompact=true|false\n  language=<value>\n  somethingNew=a|b')

it('reads the settings off the CLI and writes only what it offers', () => {
  expect(entries.map((one) => one.key)).toContain('theme')
  expect(command(entries, 'theme', 'light')).toBe('/config theme=light')
  expect(command(entries, 'theme', 'pink')).toBeUndefined()
  expect(command(entries, 'nope', 'x')).toBeUndefined()
  expect(command(entries, 'language', 'a\n/exit')).toBe('/config language=a /exit')
})

it('locks what a stronger file holds, and does not guess what is unset', () => {
  const settings = settingsOf(entries, { global: {}, layers: [['policy', {}], ['project', { language: 'ru' }], ['user', { language: 'en' }]] })
  expect(settings.find((one) => one.key === 'language')).toMatchObject({ value: 'ru', lockedBy: 'project' })
  expect(settings.find((one) => one.key === 'autoCompact')).toMatchObject({ value: 'true' })
  expect(settings.at(-1)).toEqual({ key: 'somethingNew', options: ['a', 'b'], group: 'other' })
})

it('reads the answer of the model out of whatever it wrapped it in', () => {
  expect(hitsIn('Here: ```{"hits":[{"conversationId":"c","uuid":"u","reason":"r"},{"uuid":"x"}]}```')).toEqual([{ conversationId: 'c', uuid: 'u', reason: 'r' }])
  expect(hitsIn('nothing')).toBeUndefined()
  expect(stepOf({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x/sessions.txt' } }] } })).toEqual({ kind: 'list', subject: '' })
})
