import {
  asRecord as object,
  getNativeMethod as nativeMethod,
} from '../../src/internal/browser'
import { createMessaging } from '../../src/messaging'

const messaging = createMessaging<{ where: () => number }>()
messaging.on('where', async () => {
  const tab = object(await nativeMethod('tabs', 'getCurrent')?.())
  if (typeof tab?.windowId !== 'number') throw Error('Missing current window')
  return tab.windowId
})
void (async () => {
  await messaging.ready()
  await nativeMethod('runtime', 'sendMessage')?.({ reviewReady: true })
})()
