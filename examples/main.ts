import type { Messages, Schema } from './shared'

import {
  createMessaging,
  createStorage,
  registerContext,
} from '@midra/webext-utils'

registerContext({ kind: 'content-script', world: 'MAIN' })

const messaging = createMessaging<Messages>({
  bridge: { channel: 'example-public-v1' },
})
const settings = createStorage<Schema>({
  bridge: { channel: 'example-public-v1' },
})

void (async () => {
  console.log(await messaging.send('settings:theme'))
  const stop = settings.watchMany(
    ['settings.theme'],
    (change) => console.log(change.newValue),
    { onError: console.error },
  )
  window.addEventListener('pagehide', stop, { once: true })
  await stop.ready
  console.log(await settings.get('settings.theme'))
})().catch(console.error)
// Only public data crosses this bridge. The channel is not authentication.
