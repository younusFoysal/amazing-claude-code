import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { decode, emptyBook, type Book } from './book'

export type Change = (book: Book) => void

const SAVE_MS = 15_000
const RETRY_MS = 100
/** A lock is held for one read and one write: one this old belongs to a window that died holding it. */
const STALE_MS = 10_000

/**
 * The file of the statistics, one for every window of the editor.
 *
 * What is kept in memory is not a copy of the file to write back but the changes not yet in it: a save reads
 * the file under a lock, makes the changes to what it finds, and writes that. So two windows counting the same
 * day add up, where writing back a copy would lose the other's.
 */
export class Ledger {
  private book: Book
  private changes: Change[] = []
  private timer: NodeJS.Timeout | undefined
  private seen = ''
  private closed = false

  /** [settle] has the last word on a book about to be written. */
  constructor(private readonly file: string, private readonly log: (text: string) => void, private readonly settle: Change = () => {}, private readonly saveMs = SAVE_MS) {
    this.book = emptyBook(Date.now())
    try { this.take() } catch (error) { this.complain(error) }
  }

  private get lock(): string { return `${this.file}.lock` }

  /** A change must come out the same whatever book it is made to: it is made twice, here and to the file's. */
  update(change: Change): void {
    if (this.closed) return
    change(this.book)
    this.changes.push(change)
    this.timer ??= setTimeout(() => this.save(), this.saveMs)
  }

  /** The figures as they stand, the other windows' included. */
  read(): Book {
    try { if (this.mark() !== this.seen) this.take() } catch (error) { this.complain(error) }
    return this.book
  }

  private mark(): string {
    const stat = statSync(this.file, { throwIfNoEntry: false })
    return stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : ''
  }

  /** The file, with the changes it does not have yet. */
  private take(): void {
    const seen = this.mark()
    // A file that is there and cannot be read throws, and is then not written over.
    const text = seen ? readFileSync(this.file, 'utf8') : ''
    let book = text ? decode(text, Date.now()) : undefined
    if (text && !book) {
      this.log('statistics: the file could not be understood and was put aside')
      renameSync(this.file, `${this.file}.broken-${Date.now()}`)
    }
    book ??= emptyBook(this.book.since)
    for (const change of this.changes) change(book)
    this.book = book
    this.seen = seen
  }

  /** False: somebody else is at it, or it did not work - the changes are kept for the next time. */
  private write(): boolean {
    mkdirSync(dirname(this.file), { recursive: true })
    let lock: number
    try { lock = openSync(this.lock, 'wx') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const stat = statSync(this.lock, { throwIfNoEntry: false })
      if (stat && Date.now() - stat.mtimeMs > STALE_MS) rmSync(this.lock, { force: true })
      return false
    }
    try {
      this.take()
      this.settle(this.book)
      const temporary = `${this.file}.${process.pid}.tmp`
      writeFileSync(temporary, JSON.stringify(this.book))
      renameSync(temporary, this.file)
      this.seen = this.mark()
      this.changes = []
      return true
    } finally {
      closeSync(lock)
      rmSync(this.lock, { force: true })
    }
  }

  save(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.changes.length) return
    let next = RETRY_MS
    try { if (this.write()) return } catch (error) { this.complain(error); next = this.saveMs }
    if (!this.closed) this.timer = setTimeout(() => this.save(), next)
  }

  /** The last word before the window goes: waited for, but not for long. */
  close(): void {
    clearTimeout(this.timer)
    this.closed = true
    for (let tries = 0; this.changes.length && tries < 20; tries++) {
      try { if (this.write()) return } catch (error) { return this.complain(error) }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }

  /** The code alone: the words of a file error are a path, and the path names the person. */
  private complain(error: unknown): void {
    this.log(`statistics: the file was not read or written (${(error as NodeJS.ErrnoException)?.code ?? 'unknown'})`)
  }
}
