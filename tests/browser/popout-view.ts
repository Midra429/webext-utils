import { resolveContext } from '../../src/context'
import { getNativeMethod as nativeMethod } from '../../src/internal/browser'
import { createMessaging } from '../../src/messaging'
import { getCurrentPopout } from '../../src/popout'
import { createStorage } from '../../src/storage'

function requireMethod(...path: string[]): (...args: unknown[]) => unknown {
  const method = nativeMethod(...path)
  if (!method) throw Error(`Missing native method: ${path.join('.')}`)
  return method
}

Reflect.set(globalThis, '__webextPopoutStageG', {
  async restore() {
    const handle = await getCurrentPopout()
    const context = await resolveContext()
    const epoch = await requireMethod(
      'runtime',
      'sendMessage',
    )({
      fixture: 'epoch',
    })
    if (!handle) throw Error('Expected restart popout')
    const messaging = createMessaging<{
      'popout:echo': (data: { value: string }) => string
    }>()
    try {
      const echo = await messaging
        .to(handle.associatedTabTarget())
        .send('popout:echo', { value: 'restart-check' })
      const stored = await createStorage<{
        'popout.lifecycle.last': string
      }>().get('popout.lifecycle.last')
      return {
        windowId: handle.windowId,
        kind: context.kind,
        epoch,
        echo,
        stored,
      }
    } finally {
      messaging.dispose()
    }
  },
  async close() {
    await (await getCurrentPopout())?.close()
  },
})

async function run() {
  const current = await getCurrentPopout()
  const context = await resolveContext()
  let echo: string | undefined
  if (current?.associatedTabId !== undefined) {
    const messaging = createMessaging<{
      'popout:echo': (data: { value: string }) => string
    }>()
    try {
      echo = await messaging
        .to(current.associatedTabTarget())
        .send('popout:echo', { value: 'hello' })
    } finally {
      messaging.dispose()
    }
  }
  const tab = (await requireMethod('tabs', 'getCurrent')()) as {
    id: number
    windowId: number
  }
  await requireMethod(
    'runtime',
    'sendMessage',
  )({
    fixture: 'popout-view',
    tabId: tab.id,
    windowId: tab.windowId,
    current: current?.windowId ?? null,
    kind: context.kind,
    ...(echo === undefined ? {} : { echo }),
  })
}
void run().catch(console.error)
