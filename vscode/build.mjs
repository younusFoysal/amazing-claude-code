// Bundles the extension and stages what it serves: the panel's own build and the sounds of the plugin.
import { build } from 'vite'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const panel = join(root, 'webview/dist')

if (!existsSync(join(panel, 'index.html'))) {
  console.error('The panel is not built: run `pnpm build:webview` in the root first.')
  process.exit(1)
}

await build({
  configFile: false,
  root: here,
  logLevel: 'warn',
  publicDir: false,
  ssr: { noExternal: true, external: ['vscode'] },
  build: {
    ssr: 'src/extension.ts',
    outDir: 'out',
    emptyOutDir: true,
    target: 'node20',
    rollupOptions: { external: ['vscode'], output: { format: 'cjs', entryFileNames: 'extension.js' } },
  },
})

// The Commit view and the difference of a file: pages of their own, small enough to need no framework.
for (const [entry, name] of [['main', 'view'], ['diff', 'diff']]) {
  await build({
    configFile: false,
    root: here,
    logLevel: 'warn',
    publicDir: false,
    build: {
      outDir: 'media/git',
      emptyOutDir: name === 'view',
      cssCodeSplit: false,
      lib: { entry: `src/git/view/${entry}.ts`, formats: ['iife'], name: 'page', fileName: () => `${name}.js`, cssFileName: name },
    },
  })
}
cpSync(createRequire(import.meta.url).resolve('vscode-oniguruma/release/onig.wasm'), join(here, 'media/git/onig.wasm'))

for (const [from, to] of [[panel, 'media/webview'], [join(root, 'src/main/resources/sounds'), 'media/sounds']]) {
  const target = join(here, to)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  cpSync(from, target, { recursive: true })
}
cpSync(join(root, 'LICENSE'), join(here, 'LICENSE'))

// The microphone of macOS (see native/microphone.swift). Elsewhere, and without a compiler, dictation falls back to ffmpeg.
const source = join(here, 'native/microphone.swift')
const helper = join(here, 'media/bin/microphone')
if (process.platform === 'darwin' && !(existsSync(helper) && statSync(helper).mtimeMs > statSync(source).mtimeMs)) {
  try {
    mkdirSync(dirname(helper), { recursive: true })
    const slices = ['arm64', 'x86_64'].map((arch) => {
      const slice = `${helper}-${arch}`
      execFileSync('/usr/bin/swiftc', ['-O', '-swift-version', '5', '-target', `${arch}-apple-macos11`, source, '-o', slice], { stdio: 'inherit' })
      return slice
    })
    execFileSync('/usr/bin/lipo', ['-create', ...slices, '-output', helper])
    for (const slice of slices) rmSync(slice)
    execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', helper], { stdio: 'ignore' })
    chmodSync(helper, 0o755)
  } catch (error) {
    rmSync(dirname(helper), { recursive: true, force: true })
    console.warn(`The microphone helper was not built: ${error.message}`)
  }
}
