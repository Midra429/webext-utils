import type { MessageTarget } from '../../src/messaging'

import { createMessaging, targets } from '../../src/messaging'
import {
  getPageEventName as eventName,
  PAGE_PROTOCOL,
} from '../../src/messaging/page/wire'
import { testOrigin } from './report'

type Messages = {
  'bridge:view-ready': () => void
  'bridge:await-view': () => void
  'bridge:background': (data: number) => number
  'bridge:view': (data: number) => number
  'bridge:isolated': (data: number) => number
  'bridge:title': () => string
  'bridge:check': () => void
  'bridge:denied': () => void
  'bridge:configure': (data: number) => void
  'fixture:tab-id': () => number
  'bridge:isolated-checked': () => void
  'bridge:shutdown': () => void
}
const channel = 'fixture-public'
const number = (v: unknown): v is number => typeof v === 'number'
const string = (v: unknown): v is string => typeof v === 'string'
export async function bridgeResult(
  name: string,
  run: () => Promise<void>,
): Promise<void> {
  try {
    await run()
    await fetch(`${testOrigin}/report`, {
      method: 'POST',
      body: JSON.stringify({ name, passed: true }),
    })
  } catch (error) {
    await fetch(`${testOrigin}/report`, {
      method: 'POST',
      body: JSON.stringify({ name, passed: false, error: String(error) }),
    })
  }
}
function check(value: boolean): void {
  if (!value) throw Error('Bridge assertion failed')
}
export function bridgeBackground(): void {
  const messaging = createMessaging<Messages>()
  let resolveView!: () => void
  const viewReady = new Promise<void>((resolve) => {
    resolveView = resolve
  })
  messaging.on('bridge:view-ready', (_, sender) => {
    check(sender.trust === 'extension')
    resolveView()
  })
  messaging.on('bridge:await-view', () => viewReady)
  messaging.on('fixture:tab-id', (_, sender) => {
    if (sender.tabId === undefined) throw Error('Missing sender tabId')
    return sender.tabId
  })
  messaging.on('bridge:background', (value, sender) => {
    check(
      sender.trust === 'page' &&
        typeof sender.tabId === 'number' &&
        sender.frameId === 0,
    )
    return value
  })
  messaging.on('bridge:check', async (_, sender) => {
    check(sender.trust === 'page')
    if (sender.tabId === undefined) throw Error('Missing sender tabId')
    const target: MessageTarget = {
      context: 'content-script',
      world: 'MAIN',
      tabId: sender.tabId,
      frameId: sender.frameId ?? 0,
      ...(sender.documentId ? { documentId: sender.documentId } : {}),
    }
    await bridgeResult('bridge:background-main', async () => {
      check((await messaging.to(target).send('bridge:title')) === 'main-ok')
    })
    await messaging
      .to(targets.extensionPage())
      .notify('bridge:configure', sender.tabId)
  })
}
export async function bridgeView(): Promise<void> {
  const messaging = createMessaging<Messages>()
  messaging.on('bridge:view', (value, sender) => {
    check(sender.trust === 'page')
    return value
  })
  messaging.on('bridge:configure', async (tabId) => {
    await bridgeResult('bridge:view-main', async () => {
      check(
        (await messaging
          .to(targets.contentScript(tabId, { world: 'MAIN' }))
          .send('bridge:title')) === 'main-ok',
      )
    })
  })
  await messaging.ready()
  await messaging.notify('bridge:view-ready')
}
export async function bridgeIsolated(): Promise<void> {
  const messaging = createMessaging<Messages>()
  messaging.on('bridge:isolated', (value, sender) => {
    check(sender.trust === 'page')
    return value
  })
  // Ask Background for the native tab ID without trusting a page-supplied ID.
  const tabId = await messaging.send('fixture:tab-id')
  const from = (target: MessageTarget) => ({
    target,
    validateData: number,
    validateResponse: number,
  })
  const bridge = messaging.installPageBridge({
    channel,
    allowedOrigins: [testOrigin],
    fromPage: {
      'bridge:background': from(targets.background()),
      'bridge:view': from(targets.extensionPage()),
      'bridge:isolated': from(
        targets.contentScript(tabId, { world: 'ISOLATED', frameId: 0 }),
      ),
      'bridge:await-view': { target: targets.background() },
      'bridge:check': { target: targets.background() },
      'bridge:isolated-checked': {
        target: targets.contentScript(tabId, { world: 'ISOLATED', frameId: 0 }),
      },
      'bridge:shutdown': {
        target: targets.contentScript(tabId, { world: 'ISOLATED', frameId: 0 }),
      },
    },
    toPage: {
      'bridge:title': { validateResponse: string },
    },
  })
  let finish!: () => void, checked!: () => void
  const finished = new Promise<void>((resolve) => {
    finish = resolve
  })
  const reverseChecked = new Promise<void>((resolve) => {
    checked = resolve
  })
  messaging.on('bridge:shutdown', () => {
    finish()
  })
  messaging.on('bridge:isolated-checked', () => reverseChecked)
  await bridgeResult('bridge:isolated-main', async () => {
    // MAIN announces readiness by initiating the allowed check; registration is
    // observed by bounded NO_RECEIVER retries in this fixture only.
    for (let attempt = 0; attempt < 100; attempt++) {
      const delivery = await messaging
        .to(targets.contentScript(tabId, { world: 'MAIN' }))
        .trySend('bridge:title')
      if (delivery.delivered) {
        check(delivery.value === 'main-ok')
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw Error('MAIN did not register')
  })
  checked()
  await bridgeResult('bridge:cleanup', async () => {
    await finished
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await messaging
        .to(targets.contentScript(tabId, { world: 'MAIN' }))
        .trySend('bridge:title')
      if (!result.delivered) {
        bridge.dispose()
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw Error('MAIN subscription survived dispose')
  })
}
export async function bridgeMain(): Promise<void> {
  let session = ''
  document.addEventListener(
    eventName(channel, true),
    (event) => {
      const value = JSON.parse((event as CustomEvent<string>).detail) as {
        type?: unknown
        session?: unknown
      }
      if (value.type === 'hello' && typeof value.session === 'string') {
        session = value.session
      }
    },
    { once: true },
  )
  const messaging = createMessaging<Messages>({ bridge: { channel } })
  messaging.on('bridge:title', () => 'main-ok')
  await bridgeResult('bridge:main-background', async () => {
    await messaging.ready()
    check((await messaging.send('bridge:background', 42)) === 42)
  })
  await bridgeResult('bridge:main-view', async () => {
    await messaging.notify('bridge:await-view')
    check((await messaging.send('bridge:view', 43)) === 43)
  })
  await bridgeResult('bridge:main-isolated', async () => {
    check((await messaging.send('bridge:isolated', 44)) === 44)
  })
  await bridgeResult('bridge:policy', async () => {
    for (const send of [
      () => messaging.notify('bridge:denied'),
      () => messaging.to(targets.popup()).send('bridge:background', 1),
    ]) {
      let denied = false
      try {
        await send()
      } catch (error) {
        denied =
          error instanceof Error &&
          'code' in error &&
          error.code === 'ACCESS_DENIED'
      }
      check(denied)
    }
    const forged = new Promise<void>((resolve, reject) => {
      const id = crypto.randomUUID()
      const timer = setTimeout(() => {
        document.removeEventListener(eventName(channel, false), receive)
        reject(Error('Forgery rejection timed out'))
      }, 1000)
      function receive(event: Event) {
        const value = JSON.parse((event as CustomEvent<string>).detail) as {
          id?: unknown
          ok?: unknown
          error?: { code?: unknown }
        }
        if (value.id !== id) return
        clearTimeout(timer)
        document.removeEventListener(eventName(channel, false), receive)
        if (value.ok === false && value.error?.code === 'ACCESS_DENIED')
          resolve()
        else reject(Error('Forged sender was accepted'))
      }
      document.addEventListener(eventName(channel, false), receive)
      document.dispatchEvent(
        new CustomEvent(eventName(channel, true), {
          detail: JSON.stringify({
            protocol: PAGE_PROTOCOL,
            version: 1,
            direction: 'from-page',
            type: 'request',
            session,
            id,
            name: 'bridge:background',
            mode: 'send',
            data: 1,
            sender: { id: 'forged', tabId: 123, trust: 'extension' },
          }),
        }),
      )
    })
    await forged
    await messaging.notify('bridge:check')
  })

  await messaging.notify('bridge:isolated-checked')
  await messaging.notify('bridge:shutdown')
  messaging.dispose()
}
