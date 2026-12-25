import {
  createMessaging,
  startMessagingBackground,
  targets,
} from '../../src/messaging'
import { testOrigin } from './report'

type Messages = {
  'fixture:echo': (data: number) => number
  'fixture:view': (data: number) => number
  'fixture:content': () => string
  'fixture:notice': () => void
  'fixture:throw': () => void
  'fixture:view-ready': () => void
  'fixture:content-ready': () => void
}
async function result(name: string, run: () => Promise<void>): Promise<void> {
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
  if (!value) throw Error('Messaging assertion failed')
}
export function backgroundMessaging(): void {
  startMessagingBackground()
  const messaging = createMessaging<Messages>()
  messaging.on('fixture:echo', async (value) => {
    await new Promise((resolve) => setTimeout(resolve, (100 - value) % 10))
    return value
  })
  messaging.on('fixture:throw', () => {
    throw Error('handler fixture')
  })
  messaging.on('fixture:notice', () => {})
  messaging.on('fixture:view-ready', async (_data, from) => {
    await result('messaging:background-view', async () => {
      const target = targets.extensionPage(
        from.documentId ? { documentId: from.documentId } : undefined,
      )
      const values = await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          messaging.to(target).send('fixture:view', i),
        ),
      )
      check(values.every((value, i) => value === i))
    })
  })
  messaging.on('fixture:content-ready', async (_data, from) => {
    await result('messaging:background-content', async () => {
      if (typeof from.tabId !== 'number') throw Error('Missing content tabId')
      const title = await messaging
        .to(
          targets.contentScript(from.tabId, {
            frameId: from.frameId ?? 0,
            ...(from.documentId ? { documentId: from.documentId } : {}),
          }),
        )
        .send('fixture:content')
      check(title === 'content-ok')
    })
  })
}
export async function viewMessaging(): Promise<void> {
  const messaging = createMessaging<Messages>()
  messaging.on('fixture:view', async (value) => {
    await new Promise((resolve) => setTimeout(resolve, (100 - value) % 10))
    return value
  })
  await result('messaging:view', async () => {
    await messaging.ready()
    const values = await Promise.all(
      Array.from({ length: 100 }, (_, i) => messaging.send('fixture:echo', i)),
    )
    check(values.every((value, i) => value === i))
    await messaging.notify('fixture:notice')
    try {
      await messaging.tryNotify('fixture:throw')
      throw Error('Expected handler failure')
    } catch (error) {
      check(
        error instanceof Error &&
          'code' in error &&
          error.code === 'HANDLER_ERROR',
      )
    }
    const missing = await messaging
      .to(targets.popup())
      .trySend('fixture:content')
    check(!missing.delivered)
    await messaging.notify('fixture:view-ready')
  })
}
export async function contentMessaging(): Promise<void> {
  const messaging = createMessaging<Messages>()
  messaging.on('fixture:content', () => 'content-ok')
  await result('messaging:isolated', async () => {
    await messaging.ready()
    check((await messaging.send('fixture:echo', 42)) === 42)
    await messaging.notify('fixture:content-ready')
  })
  // Keep the receiver alive for Background's reverse request; no heartbeat.
}
