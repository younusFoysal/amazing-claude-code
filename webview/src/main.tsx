import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { send } from './bridge'
import { Crash } from './components/Crash'
import { Splash } from './components/Splash'
import { brand } from './host'
import { startHostTheme } from './hostTheme'
import { applyTheme, themeFromAddress } from './theme'
import './base.css'

// The theme goes on before anything renders - the IDE wrote it into the address for exactly this (see
// theme.ts): a light IDE must not open its panel on a frame of the dark theme.
const firstTheme = themeFromAddress(window.location.search)
if (firstTheme) applyTheme(firstTheme)
startHostTheme()
// A personal host's panel is drawn quietly: see [data-acc-look] in the composer's and the shell's styles.
if (brand()) document.documentElement.setAttribute('data-acc-look', 'clean')

const container = document.getElementById('root')

if (!container) throw new Error('Root container is missing in index.html')

/**
 * Everything that fell over outside React goes into the IDE's log.
 *
 * The panel lives in an embedded browser rendering offscreen: nobody sees its console, and any error
 * outside the component tree (an event handler, a rejected promise) used to disappear without a trace -
 * leaving only the account "it hung". Now such an account can be checked against the log.
 */
window.addEventListener('error', (event) => {
  send({ type: 'trace', message: `uncaught: ${event.error?.stack ?? event.message}` })
})

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason
  send({ type: 'trace', message: `unhandled rejection: ${reason?.stack ?? String(reason)}` })
})

// The splash beside the panel rather than inside it: the panel swaps its whole tree when the IDE's
// first answer arrives, which is the very moment the splash is covering (see Splash.tsx).
createRoot(container).render(
  <StrictMode>
    <Crash>
      <App />
    </Crash>
    <Splash />
  </StrictMode>,
)
