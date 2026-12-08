/**
 * The words the opening screens of a personal host greet with (see Brand in host.ts). Not in the dictionaries: they are
 * one person's, in the language that person asked for.
 */
export const hello = (hour: number): string => {
  if (hour < 5) return 'Still up'
  if (hour < 12) return 'Good morning'
  if (hour < 18) return 'Good afternoon'
  return 'Good evening'
}

export const LINES: readonly string[] = [
  'Let’s build something today.',
  'What should we improve?',
  'Let’s solve a hard one.',
  'Let’s make this one better.',
  'Where were we?',
  'Let’s ship something.',
  'Excited to work together!',
]

/** Another one every time, and never the one just seen. */
let last = -1
export const nextLine = (random: () => number = Math.random): string => {
  const at = Math.floor(random() * (LINES.length - 1))
  last = last >= 0 && at >= last ? at + 1 : at
  return LINES[last]!
}

/** How long ago, as short as a list can carry it. */
export const ago = (at: number, now: number): string => {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`
  return new Date(at).toLocaleDateString('en', { month: 'short', day: 'numeric' })
}
