import { useEffect, useRef } from 'react'

/** The rhythm of VS Code's own chat: a quick answer stays silent, and a long one is heard now and then. */
export const WORKING_SOUND_AFTER = 4000
/** Five seconds of quiet after a sound a second long. */
export const WORKING_SOUND_EVERY = 6000

/** Plays over and over while `on`, until the moment it is not; returns how to stop. */
export const repeatWorkingSound = (play: () => void): (() => void) => {
  let timer = setTimeout(function again() {
    play()
    timer = setTimeout(again, WORKING_SOUND_EVERY)
  }, WORKING_SOUND_AFTER)
  return () => clearTimeout(timer)
}

export const useWorkingSound = (on: boolean, play: () => void): void => {
  // Today's volume rather than the one the work began at.
  const latest = useRef(play)
  latest.current = play

  useEffect(() => (on ? repeatWorkingSound(() => latest.current()) : undefined), [on])
}
