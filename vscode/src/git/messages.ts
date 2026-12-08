import type { Change, Kind, Parts } from './git'
import type { Paint } from './paint'

/** What the Commit view and the extension say to each other. */
export interface ShownRepo { root: string; name: string; folder: string; color: string; branch: string; ahead: number; behind: number; unfinished: string; error?: string; changes: Change[] }
export interface ShownStash { sha: string; root: string; repo: string; color: string; message: string; when: string }
/** `parts`: the files of which only some changes are wanted, and which. */
export type Picked = { root: string; paths: string[]; parts?: Parts }[]

export type ToView =
  | { type: 'state'; ready: boolean; repos: ShownRepo[]; stashes: ShownStash[] }
  | { type: 'busy'; what: '' | 'commit' | 'write' }
  | { type: 'message'; text: string }
  | { type: 'committed'; roots: string[]; all: boolean }
  | { type: 'tick'; root: string; path: string; on: boolean; parts?: string[] }
  | { type: 'point'; root: string; path: string }

export type FromView =
  | { type: 'ready' | 'refresh' | 'history' | 'push' }
  | { type: 'commit'; picked: Picked; message: string; amend: boolean; push: boolean }
  | { type: 'write' | 'rollBack' | 'stash'; picked: Picked }
  | { type: 'ticked'; picked: Picked }
  | { type: 'amend'; picked: Picked }
  | { type: 'diff' | 'open'; root: string; path: string }
  | { type: 'branch'; root: string }
  | { type: 'unstash'; sha: string; what: 'apply' | 'pop' | 'drop' }

/** And what the difference of a file and the extension do. */
export interface Looks { split: boolean; fold: boolean; loose: boolean }
export interface About { name: string; path: string; from: string; kind: Kind; head: string; at: number; of: number }
interface Page { about: About; looks: Looks; lineHeight: number; tabSize: number }

export type ToDiff =
  | Page & { type: 'diff'; id: number; /** Another file than the one before. */ fresh: boolean; left: string[]; right: string[] }
  | Page & { type: 'note'; note: string }
  | { type: 'paint'; id: number; left?: Paint; right?: Paint }
  /** `blocks`: which of its changes; none when the file goes whole or not at all. */
  | { type: 'ticked'; id: number; on: 'all' | 'some' | 'none'; blocks?: boolean[] }

export type FromDiff =
  | { type: 'ready' | 'native' }
  | { type: 'looks'; looks: Looks }
  | { type: 'step'; by: 1 | -1 }
  | { type: 'tick'; on: boolean }
  | { type: 'part'; id: number; block: number; on: boolean }
  | { type: 'edit'; line: number }
  | { type: 'putBack'; id: number; l0: number; l1: number; r0: number; r1: number }
