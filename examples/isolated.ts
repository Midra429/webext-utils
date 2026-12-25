import type { Messages, Schema } from './shared'

import { createMessaging, createStorage, targets } from '@midra/webext-utils'

const messaging = createMessaging<Messages>()
messaging.on('page:title', () => document.title)

const bridge = messaging.installPageBridge({
  channel: 'example-public-v1',
  allowedOrigins: ['https://example.com'],
  fromPage: {
    'settings:theme': {
      target: targets.background(),
      validateResponse: (v): v is 'light' | 'dark' =>
        v === 'light' || v === 'dark',
    },
  },
})

createStorage<Schema>()
  .namespace('settings')
  .exposeToPage(bridge, {
    read: ['theme'],
    watch: ['theme'],
    validate: {
      theme: (v): v is 'light' | 'dark' => v === 'light' || v === 'dark',
    },
  })
// Keep the bridge alive for the document; it manages pagehide/BFCache itself.
