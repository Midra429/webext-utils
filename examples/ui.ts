import type { Messages, Schema } from './shared'

import {
  createMessaging,
  createStorage,
  getCurrentPopout,
  isWebextError,
  openPopout,
  registerSidePanelPage,
  resolveContext,
  toggleSidePanel,
} from '@midra/webext-utils'

function requireElement<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector)
  if (!element) throw new Error(`Missing element: ${selector}`)
  return element
}

const output = requireElement<HTMLOutputElement>('#status')
function showError(error: unknown) {
  output.value = isWebextError(error)
    ? `${error.code}: ${error.message}`
    : String(error)
}

const messaging = createMessaging<Messages>()
const settings = createStorage<Schema>().namespace('settings')

async function start() {
  // Verify the popout token before registering any receiving message handlers.
  const current = await getCurrentPopout()
  const context = await resolveContext()

  // Announce the side panel so onSidePanelOpened/Closed work everywhere.
  if (context.kind === 'side-panel') registerSidePanelPage()

  output.value = `${context.kind}: ${await settings.get('theme', 'light')}`

  const stop = settings.watchMany(
    ['theme'],
    ({ newValue }) => {
      output.value = newValue ?? 'light'
    },
    { onError: showError },
  )
  await stop.ready

  requireElement('#theme').addEventListener('click', () => {
    void (async () => {
      const value = await settings.get('theme')
      await settings.set('theme', value === 'dark' ? 'light' : 'dark')
    })().catch(showError)
  })

  requireElement('#popout').addEventListener('click', () => {
    void openPopout({
      source:
        current?.source ??
        (context.kind === 'side-panel' ? 'side-panel' : 'popup'),
      reuseKey: 'example',
    }).catch(showError)
  })

  // Call it directly in the click handler, without awaiting anything first.
  requireElement('#panel').addEventListener('click', () => {
    void toggleSidePanel().catch(showError)
  })

  requireElement('#title').addEventListener('click', () => {
    void (async () => {
      if (current?.associatedTabId === undefined) {
        output.value = 'Open a popout with associatedTabId to inspect a tab'
        return
      }
      output.value = await messaging
        .to(current.associatedTabTarget())
        .send('page:title')
    })().catch(showError)
  })

  window.addEventListener(
    'pagehide',
    () => {
      stop()
      messaging.dispose()
    },
    { once: true },
  )
}

void start().catch(showError)
