import type { Json } from '../platform'

export type Reason = 'trouble' | 'rateLimit' | 'extraUsage' | 'permission' | 'question' | 'plan'

/** What a lock screen says, in the panel's language: PushWords.kt. {} is the tool, or the project. */
const WORDS: Record<Reason, Record<string, string>> = {
  permission: {
    'zh-Hans': '授权：{}',
    'ru': 'Разрешение: {}',
    'uk': 'Дозвіл: {}',
    'es': 'Permiso: {}',
    'pt-BR': 'Permissão: {}',
    'de': 'Berechtigung: {}',
    'fr': 'Autorisation : {}',
    'ja': '権限：{}',
    'ko': '권한: {}',
    'en': 'Permission: {}',
  },
  question: {
    'zh-Hans': 'Claude 有事情要问你',
    'ru': 'Claude о чём-то спрашивает',
    'uk': 'Claude щось питає',
    'es': 'Claude te está preguntando algo',
    'pt-BR': 'O Claude está perguntando uma coisa',
    'de': 'Claude fragt dich etwas',
    'fr': 'Claude te demande quelque chose',
    'ja': 'Claude が質問しています',
    'ko': 'Claude가 무언가 묻고 있어요',
    'en': 'Claude is asking you something',
  },
  plan: {
    'zh-Hans': '计划已经准备好了',
    'ru': 'План готов - ждёт вас',
    'uk': 'План готовий - чекає на вас',
    'es': 'Hay un plan listo para ti',
    'pt-BR': 'Tem um plano pronto para você',
    'de': 'Ein Plan wartet auf dich',
    'fr': 'Un plan est prêt pour toi',
    'ja': '計画ができました',
    'ko': '계획이 준비됐어요',
    'en': 'A plan is ready for you',
  },
  rateLimit: {
    'zh-Hans': '你已经用满了额度',
    'ru': 'Вы упёрлись в лимит',
    'uk': 'Ви вперлися в ліміт',
    'es': 'Has llegado al límite',
    'pt-BR': 'Você bateu no limite',
    'de': 'Du hast ein Limit erreicht',
    'fr': 'Tu as atteint une limite',
    'ja': '上限に達しました',
    'ko': '한도에 도달했어요',
    'en': 'You have hit a limit',
  },
  extraUsage: {
    'zh-Hans': '套餐已用完 - 之后的工作开始计费',
    'ru': 'План исчерпан - работа пошла за деньги',
    'uk': 'План вичерпано - робота пішла за гроші',
    'es': 'El plan se ha agotado - a partir de ahora se factura',
    'pt-BR': 'O plano acabou - daqui em diante é cobrado',
    'de': 'Das Kontingent ist aufgebraucht - ab jetzt wird abgerechnet',
    'fr': 'Le forfait est épuisé - le travail est maintenant facturé',
    'ja': 'プランを使い切りました - ここからは課金されます',
    'ko': '요금제를 다 썼어요 - 이후로는 청구돼요',
    'en': 'The plan is used up - the work is now billed',
  },
  trouble: {
    'zh-Hans': '{} 出问题了',
    'ru': 'В проекте {} что-то сломалось',
    'uk': 'У проєкті {} щось зламалося',
    'es': 'Algo se ha roto en {}',
    'pt-BR': 'Algo quebrou em {}',
    'de': 'In {} ist etwas kaputtgegangen',
    'fr': 'Quelque chose a cassé dans {}',
    'ja': '{} で何かが壊れました',
    'ko': '{}에서 무언가 고장났어요',
    'en': 'Something broke in {}',
  },
}

/** The words for a permission whose tool is not known never come up here: the CLI always names it. */
export const pushTitle = (reason: Reason, language: string, about: string): string =>
  // Split and joined: a replacement string has characters of its own.
  (WORDS[reason][language] ?? WORDS[reason]['en']!).split('{}').join(about)

const LIMIT = /(rate|usage|quota)[ -]?limit|limit (reached|exceeded|is used up)|out of (usage|credits)/i

export const reasonOfError = (text: string): Reason => (LIMIT.test(text) ? 'rateLimit' : 'trouble')

/** What the CLI says of the account's limits: nothing, that the work has stopped, or that it is now paid for. */
export const limitOf = (event: Json, now = Date.now()): { reason: Reason; key: string } | undefined => {
  const info = event['type'] === 'rate_limit_event' ? event['rate_limit_info'] : undefined
  if (!info) return undefined
  const key = `${info.rateLimitType ?? ''} ${info.resetsAt ?? ''}`
  if (info.isUsingOverage === true || info.overageInUse === true) return { reason: 'extraUsage', key }
  const stale = typeof info.resetsAt === 'number' && info.resetsAt * 1000 <= now
  return String(info.status ?? '').toLowerCase() === 'rejected' && info.rateLimitGraceActive !== true && !stale ? { reason: 'rateLimit', key } : undefined
}
