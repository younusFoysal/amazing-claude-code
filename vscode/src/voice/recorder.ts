import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync } from 'node:fs'
import type { VoiceDevice } from '../../../webview/src/protocol'
import { childEnv } from '../cli'

/*
 * The microphone. A webview may not have one, so a program of its own records: on macOS the helper of
 * vscode/native, elsewhere - or without it - ffmpeg, arecord, parecord, whichever is there.
 *
 * None of them may outlive us. Stopped, it is told to end and then killed; with the extension host dead, the
 * helper sees its stdin close, and the others have nowhere left to write.
 */

export const SAMPLE_RATE = 16_000
/** For the programs that can be told: a little past the dictation's own ceiling. */
const SECONDS = '130'
const KILL_AFTER_MS = 500

export interface Program { command: string; args: string[] }
export type MicProblem = 'denied' | 'none' | 'failed'
export interface RecorderEvents { audio(chunk: Uint8Array): void; failed(problem: MicProblem): void }
export interface Recorder { stop(): void }
export interface Microphone { devices(): Promise<VoiceDevice[]>; record(device: string, on: RecorderEvents): Recorder }

const run = (command: string, args: string[]): Promise<{ stdout: string; stderr: string }> =>
  new Promise((resolve) => execFile(command, args, { timeout: 4_000, windowsHide: true, env: childEnv() }, (_, stdout, stderr) => resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })))

const FFMPEG_OUT = ['-t', SECONDS, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', '-flush_packets', '1', 'pipe:1']
const ffmpeg = (format: string, input: string): Program => ({ command: 'ffmpeg', args: ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', format, '-i', input, ...FFMPEG_OUT] })

/** The microphones in what `ffmpeg -list_devices` prints for dshow. */
export const dshowDevices = (text: string): string[] => [...text.matchAll(/"([^"]+)"\s*\(audio\)/g)].map((match) => match[1]!)

/** What to try, in order. */
export const programs = (platform: string, helper: string | undefined, device: string): Program[] => {
  if (platform === 'darwin') return [...(helper ? [{ command: helper, args: ['--record', ...(device ? ['--device', device] : [])] }] : []), ffmpeg('avfoundation', ':default')]
  if (platform === 'win32') return device ? [ffmpeg('dshow', `audio=${device}`)] : []
  return [
    ffmpeg('pulse', device || 'default'),
    ...(device ? [] : [ffmpeg('alsa', 'default')]),
    { command: 'arecord', args: ['-q', '-t', 'raw', '-f', 'S16_LE', '-r', String(SAMPLE_RATE), '-c', '1', '-d', SECONDS] },
    { command: 'parecord', args: ['--raw', '--format=s16le', `--rate=${SAMPLE_RATE}`, '--channels=1', ...(device ? [`--device=${device}`] : [])] },
  ]
}

const live = new Set<ChildProcess>()
process.on('exit', () => { for (const child of live) child.kill('SIGKILL') })

/** The first of the programs that gives any sound. One that ends before it has is passed over for the next. */
export const startRecorder = (candidates: () => Program[] | Promise<Program[]>, on: RecorderEvents): Recorder => {
  let stopped = false
  let child: ChildProcess | undefined
  const end = (one: ChildProcess): void => {
    one.stdin?.destroy()
    one.kill('SIGTERM')
    setTimeout(() => { if (live.has(one)) one.kill('SIGKILL') }, KILL_AFTER_MS).unref()
  }
  const fail = (problem: MicProblem): void => { if (!stopped) { stopped = true; on.failed(problem) } }

  const attempt = (rest: Program[], found: boolean): void => {
    if (stopped) return
    const [program, ...others] = rest
    if (!program) return fail(found ? 'failed' : 'none')
    const one = spawn(program.command, program.args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: childEnv() })
    child = one
    live.add(one)
    let sounded = false
    let missing = false
    let odd: Buffer | undefined
    one.stdin!.on('error', () => {})
    one.stdout!.on('data', (data: Buffer) => {
      if (stopped) return
      sounded = true
      const all = odd ? Buffer.concat([odd, data]) : data
      // Whole samples only: a pipe cuts where it likes.
      const whole = all.length & ~1
      odd = whole < all.length ? Buffer.from(all.subarray(whole)) : undefined
      if (whole) on.audio(all.subarray(0, whole))
    })
    one.on('error', (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT' || error.code === 'EACCES') missing = true; if (!one.pid) over(null) })
    const over = (code: number | null): void => {
      if (!live.delete(one) || stopped) return
      // Refused by the person: another program would be refused the same way.
      if (code === 2 && program.args[0] === '--record') return fail('denied')
      if (sounded) return fail('failed')
      attempt(others, found || !missing)
    }
    one.on('close', over)
  }

  void Promise.resolve().then(candidates).then((all) => attempt(all, false), () => fail('failed'))
  return { stop() { stopped = true; if (child && live.has(child)) end(child) } }
}

export const systemMicrophone = (helperPath: string): Microphone => {
  const { platform } = process
  const helper = (): string | undefined => {
    if (platform !== 'darwin' || !existsSync(helperPath)) return undefined
    try { accessSync(helperPath, constants.X_OK) } catch { try { chmodSync(helperPath, 0o755) } catch { return undefined } }
    return helperPath
  }
  const windowsDevices = async (): Promise<string[]> => dshowDevices((await run('ffmpeg', ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'])).stderr)
  return {
    async devices() {
      try {
        if (platform === 'darwin') { const path = helper(); return path ? JSON.parse((await run(path, ['--list-devices'])).stdout) : [] }
        if (platform === 'win32') return (await windowsDevices()).map((name) => ({ id: name, label: name }))
        const names = (await run('pactl', ['list', 'short', 'sources'])).stdout.split('\n').map((line) => line.split('\t')[1] ?? '')
        return names.filter((name) => name && !name.endsWith('.monitor')).map((name) => ({ id: name, label: name }))
      } catch { return [] }
    },
    record: (device, on) => startRecorder(async () => programs(platform, helper(), device || (platform === 'win32' ? (await windowsDevices())[0] ?? '' : '')), on),
  }
}
