// Consumes the built package through its real exports (no source alias).
import {
  createMessaging,
  createStorage,
  getCurrentPopout,
  getSidePanelPage,
  openPopout,
  resolveContext,
  startMessagingBackground,
  startPopoutBackground,
  startStorageBackground,
  targets,
} from '@midra/webext-utils'

import { getNativeMethod as nativeMethod } from '../../src/internal/browser'

declare const TEST_ORIGIN: string

type Messages = {
  'integration:inspect': () => {
    kind: string
    theme: string
    title: string
    source: string
  }
  'integration:title': () => string
  'integration:set': (value: string) => void
}
type Schema = { 'integration.theme': string }
const messaging = createMessaging<Messages>()
const settings = createStorage<Schema>().namespace('integration')
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function requireMethod(...path: string[]): (...args: unknown[]) => unknown {
  const method = nativeMethod(...path)
  if (!method) throw Error(`Missing native method: ${path.join('.')}`)
  return method
}

export function integrationContent(): void {
  messaging.on('integration:title', () => document.title)
}
export async function integrationView(): Promise<void> {
  await getCurrentPopout()
  await resolveContext()
  messaging.on('integration:set', (value) => settings.set('theme', value))
  messaging.on('integration:inspect', async () => {
    const handle = await getCurrentPopout()
    if (!handle) throw Error('Missing popout')
    const context = await resolveContext()
    const title = await messaging
      .to(handle.associatedTabTarget())
      .send('integration:title')
    const theme = await settings.get('theme')
    if (theme === undefined) throw Error('Missing theme')
    return {
      kind: context.kind,
      theme,
      title,
      source: handle.source,
    }
  })
  void messaging.ready()
}
export function integrationBackground(): void {
  // Register at evaluation time, before any await.
  startMessagingBackground()
  startStorageBackground()
  startPopoutBackground()
  void (async () => {
    const reports: { name: string; passed: boolean; error?: string }[] = []
    async function test(name: string, run: () => Promise<void>) {
      try {
        await run()
        reports.push({ name, passed: true })
      } catch (error) {
        reports.push({ name, passed: false, error: String(error) })
      }
    }
    let tabId: number | undefined
    const handles: Awaited<ReturnType<typeof openPopout>>[] = []
    const ensure = (
      value: unknown,
      detail = 'Integration assertion failed',
    ) => {
      if (!value) throw Error(detail)
    }
    await test('integration:five-modules', async () => {
      ensure(
        (await resolveContext()).kind === 'background',
        'Background context',
      )
      const tab = (await requireMethod(
        'tabs',
        'create',
      )({
        url: `${TEST_ORIGIN}/target`,
      })) as { id: number }
      tabId = tab.id
      let ready = false
      for (let n = 0; n < 100; n++) {
        const result = await messaging
          .to(targets.contentScript(tabId))
          .trySend('integration:title')
        if (result.delivered) {
          ready = true
          break
        }
        await delay(30)
      }
      ensure(ready, 'Content receiver registration')
      await settings.migrate({
        version: 1,
        steps: { 1: (draft) => draft.set('theme', 'dark') },
      })
      const page = await getSidePanelPage()
      ensure(page?.endsWith('/integrated.html'), `Panel page: ${page}`)
      for (const source of ['popup', 'side-panel'] as const) {
        const handle = await openPopout({
          source,
          associatedTabId: tabId,
        })
        handles.push(handle)
        ensure(handle.page === page, `Shared page: ${handle.page} vs ${page}`)
        let response: ReturnType<Messages['integration:inspect']> | undefined
        for (let n = 0; n < 100; n++) {
          const result = await messaging
            .to(targets.popout({ windowId: handle.windowId }))
            .trySend('integration:inspect')
          if (result.delivered) {
            response = result.value
            break
          }
          await delay(30)
        }
        ensure(
          response?.kind === 'popout' &&
            response.theme === 'dark' &&
            response.title === 'Associated tab fixture' &&
            response.source === source,
          `View response: ${JSON.stringify(response)} for ${source}`,
        )
      }
    })
    await test('integration:cross-view-watch', async () => {
      ensure(handles.length === 2)
      const [firstHandle] = handles
      if (!firstHandle) throw Error('Missing popout handle')
      const events: string[] = []
      const stop = settings.watch('theme', (e) => {
        if (e.newValue) events.push(e.newValue)
      })
      try {
        await messaging
          .to(targets.popout({ windowId: firstHandle.windowId }))
          .notify('integration:set', 'light')
        for (let n = 0; n < 100 && events.length === 0; n++) await delay(20)
        ensure(events.length === 1 && events[0] === 'light')
        for (const handle of handles) {
          const response = await messaging
            .to(targets.popout({ windowId: handle.windowId }))
            .send('integration:inspect')
          ensure(response.theme === 'light')
        }
      } finally {
        stop()
      }
    })
    await test('integration:cleanup', async () => {
      for (const handle of handles) await handle.close()
      if (tabId !== undefined) await requireMethod('tabs', 'remove')(tabId)
      await settings.remove('theme')
      messaging.dispose()
    })
    for (const result of reports)
      await fetch(`${TEST_ORIGIN}/report`, {
        method: 'POST',
        body: JSON.stringify(result),
      })
  })()
}
