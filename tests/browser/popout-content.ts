import { getNativeMethod as nativeMethod } from '../../src/internal/browser'
import { createMessaging } from '../../src/messaging'
import { createStorage } from '../../src/storage'

const messaging = createMessaging<{
  'popout:echo': (data: { value: string }) => string
}>()
const storage = createStorage<{ 'popout.lifecycle.last': string }>()
messaging.on('popout:echo', async ({ value }) => {
  await storage.set('popout.lifecycle.last', `${value}:isolated`)
  const saved = await storage.get('popout.lifecycle.last')
  if (saved === undefined) throw Error('Missing stored lifecycle value')
  return saved
})
void (async () => {
  await messaging.ready()
  const sendMessage = nativeMethod('runtime', 'sendMessage')
  if (!sendMessage) throw Error('Missing runtime.sendMessage')
  await sendMessage({ fixture: 'content-ready' })
})().catch(console.error)
