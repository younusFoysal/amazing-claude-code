import { dirname, join } from 'node:path'
import type { VoiceHotkeyCap } from '../../../webview/src/protocol'
import type { HubAccess, MakeFeature } from '../feature'
import { balanceOf, DEEPGRAM, grant, MODEL, type Place } from './deepgram'
import { Dictation } from './dictation'
import { LANGUAGES, languageOr } from './languages'
import { systemMicrophone, type Microphone, type MicProblem } from './recorder'

const SECRET = 'deepgram'
const PRIVACY = 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'

/** The keys of package.json's `agentPanel.dictate`. A rebound one is not known here: VS Code tells nobody. */
const toggleCaps = (): VoiceHotkeyCap[] => {
  const word = (text: string): VoiceHotkeyCap => ({ glyph: '', text, side: '' })
  return process.platform === 'darwin' ? [{ glyph: 'command', text: '', side: '' }, word('Shift'), word('Space')] : [word('Ctrl'), word('Shift'), word('Space')]
}

/** [microphone] and [place] are the tests': nothing they do may listen, or reach Deepgram. */
export const makeVoice = (hub: HubAccess, microphone: Microphone, place: Place = DEEPGRAM) => {
  const { at } = hub
  const pref = <T>(name: string, fallback: T): T => at.getState<T>('global', `voice.${name}`) ?? fallback
  const settings = () => ({ enabled: pref('enabled', false), language: languageOr(pref('language', '')), device: pref('device', ''), trainingOptOut: pref('trainingOptOut', false) })
  const key = async (): Promise<string> => (await at.secrets.get(SECRET)) ?? ''

  const explain = async (problem: MicProblem): Promise<void> => {
    if (problem === 'denied') {
      if (await at.warn('VS Code may not use the microphone. Allow it in System Settings, under Privacy & Security > Microphone, and start VS Code again.', 'Open Settings')) at.openExternal(PRIVACY)
    } else if (problem === 'none') {
      await at.warn('Dictation found nothing to record with. Install ffmpeg and make sure it is on your PATH.')
    }
  }

  const dictation = new Dictation({
    microphone, place, settings, key,
    state: (state) => hub.send({ type: 'voiceState', ...state }),
    text: (text, final) => hub.send({ type: 'voiceText', text, final }),
    problem: (problem) => { at.log(`voice: the microphone ${problem === 'none' ? 'has no recorder' : problem}`); void explain(problem) },
  })

  let asked = 0
  const sendConfig = async (): Promise<void> => {
    const mine = ++asked
    const [devices, secret] = await Promise.all([microphone.devices().catch(() => []), key().catch(() => '')])
    // Two settings changed at once: the later answer is the one that stands.
    if (mine !== asked) return
    const none = { caps: [] }
    hub.send({
      type: 'voiceConfig', ...settings(), languages: LANGUAGES, devices, keyHint: secret ? `…${secret.slice(-4)}` : '',
      // There is no "held" in VS Code: a keybinding never hears the key go up. And no mouse buttons.
      hotkeys: { push: none, hold: { caps: toggleCaps() }, pushMouse: none, holdMouse: none },
    })
  }

  const set = (name: string, value: unknown): Promise<void> => { at.setState('global', `voice.${name}`, value); return sendConfig() }

  const sendBalance = async (): Promise<void> => {
    hub.send({ type: 'voiceBalanceIs', state: 'checking' })
    const secret = await key()
    hub.send({ type: 'voiceBalanceIs', ...(secret ? await balanceOf(secret, place) : { state: 'none' as const }) })
  }

  const sendGrant = async (id: string): Promise<void> => {
    const { enabled, language, trainingOptOut } = settings()
    const secret = enabled ? await key() : ''
    const answer = !enabled ? { error: 'off' } : !secret ? { error: 'no-key' } : await grant(secret, place)
    hub.send({ type: 'voiceGrant', id, ...answer, ...('token' in answer ? { language, model: MODEL, trainingOptOut } : {}) })
  }

  const handle: NonNullable<ReturnType<MakeFeature>['handle']> = async (message) => {
    switch (message.type) {
      case 'voiceConfig': await sendConfig(); return true
      case 'voiceStart': await dictation.start(message.mode); return true
      case 'voiceStop': dictation.stop(); return true
      case 'voiceCancel': dictation.cancel(); return true
      case 'voiceEnabled':
        if (!message.enabled) dictation.cancel()
        await set('enabled', message.enabled)
        return true
      case 'voiceLanguage': await set('language', languageOr(message.language)); return true
      case 'voiceDevice': await set('device', message.device); return true
      case 'voiceTrainingOptOut': await set('trainingOptOut', message.optOut); return true
      case 'voiceKey': {
        const secret = message.key.trim()
        await at.secrets.set(SECRET, secret || undefined)
        await sendConfig()
        // Checked at once: the worst time to learn of a mistyped key is while talking.
        if (secret) await sendBalance()
        else hub.send({ type: 'voiceBalanceIs', state: 'none' })
        return true
      }
      case 'voiceBalance': await sendBalance(); return true
      case 'voiceCaptureHotkey':
        // VS Code binds its keys itself. The panel is told its wait is over, or it would wait for ever.
        if (message.slot === 'push' || message.slot === 'hold') at.openKeybindings()
        hub.send({ type: 'voiceCapture', slot: message.slot, problem: 'cancelled' })
        return true
      case 'voiceClearHotkey': at.openKeybindings(); await sendConfig(); return true
      case 'voiceStopCapture': return true
      case 'voiceToken': await sendGrant(message.id); return true
      default: return false
    }
  }

  return {
    name: 'voice',
    // Not async itself: a promise for somebody else's message would put a wait before every one of them.
    handle: (message: Parameters<typeof handle>[0]) => (message.type.startsWith('voice') ? handle(message) : false),
    attached: () => { void sendConfig(); dictation.publish() },
    dispose: () => dictation.cancel(),
  }
}

export const voice: MakeFeature = (hub) => makeVoice(hub, systemMicrophone(join(dirname(hub.at.soundsDir), 'bin', 'microphone')))
