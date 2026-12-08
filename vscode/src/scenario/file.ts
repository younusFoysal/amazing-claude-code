import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { projectKey } from './model'

/** Where this machine keeps a project's runs, hours and queue - the plugin's own folder. */
export const bookFile = (folder: string, cwd: string, name: string): string => join(homedir(), '.amazing-claude-code', folder, projectKey(cwd), name)

/** Beside the file and then onto it: a reader sees yesterday's list or today's, never half of either. */
export const putFile = (path: string, text: string): boolean => {
  const beside = `${path}.${process.pid}.part`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(beside, text)
    renameSync(beside, path)
    return true
  } catch {
    rmSync(beside, { force: true })
    return false
  }
}

export const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const WAIT_MS = 2000
const STALE_MS = 10_000
const napping = new Int32Array(new SharedArrayBuffer(4))

/**
 * One small JSON file of a project, with a lock across windows and a reading that tells "could not" from "nothing".
 *
 * Node has no file locks, so the lock is a file made by whoever gets there first. It is not the plugin's `.lock`,
 * which is always there and is locked by the kernel: an IDE and VS Code on one project take no turns with each other.
 */
export class ScenarioFile {
  constructor(readonly path: string) {}

  /** Undefined for a file that is there and cannot be read - never the same answer as an empty one. */
  read(): { text: string } | 'missing' | undefined {
    if (!existsSync(this.path)) return 'missing'
    try {
      const text = readFileSync(this.path, 'utf8')
      return text.trim() ? { text } : undefined
    } catch {
      return undefined
    }
  }

  put(text: string): boolean {
    return putFile(this.path, text)
  }

  /**
   * What [work] returned, or undefined when another window would not let go. A file system that cannot make the
   * lock at all is no reason to refuse: the work is done without one.
   */
  underLock<T>(work: () => T): T | undefined {
    const lock = `${this.path}.hold`
    const token = `${process.pid} ${randomUUID()}`
    const until = Date.now() + WAIT_MS
    let held = false
    for (;;) {
      try {
        mkdirSync(dirname(lock), { recursive: true })
        writeFileSync(lock, token, { flag: 'wx' })
        held = true
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') break
      }
      if (this.breakStale(lock)) continue
      if (Date.now() >= until) return undefined
      Atomics.wait(napping, 0, 0, 20)
    }
    try {
      return work()
    } finally {
      if (held) {
        try { if (readFileSync(lock, 'utf8') === token) rmSync(lock, { force: true }) } catch { /* taken from us as stale */ }
      }
    }
  }

  /** The same for what only looks: a file that is not there needs no lock, and no folder made for one. */
  look<T>(work: () => T): T | undefined {
    return existsSync(this.path) ? this.underLock(work) : work()
  }

  private breakStale(lock: string): boolean {
    const isStale = (path: string): boolean => {
      const pid = Number.parseInt(readFileSync(path, 'utf8'), 10)
      return (pid > 0 && !processAlive(pid)) || Date.now() - statSync(path).mtimeMs > STALE_MS
    }
    const aside = `${lock}.${randomUUID()}`
    try {
      if (!isStale(lock)) return false
      // Moved away rather than deleted: between the look and the deed somebody else may have made a fresh one.
      renameSync(lock, aside)
      if (!isStale(aside)) try { linkSync(aside, lock) } catch { /* made again already */ }
      rmSync(aside, { force: true })
      return true
    } catch {
      return false
    }
  }
}
