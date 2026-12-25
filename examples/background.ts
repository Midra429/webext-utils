import type { Messages, Schema } from './shared'

import {
  createMessaging,
  createStorage,
  onSidePanelClosed,
  onSidePanelOpened,
  startMessagingBackground,
  startPopoutBackground,
  startSidePanelBackground,
  startStorageBackground,
} from '@midra/webext-utils'

// Register everything before the first await, on every Background start.
startMessagingBackground()
startStorageBackground()
startPopoutBackground()
startSidePanelBackground()

onSidePanelOpened(({ windowId }) => console.log('panel opened', windowId))
onSidePanelClosed(({ windowId }) => console.log('panel closed', windowId))

const messaging = createMessaging<Messages>()
const settings = createStorage<Schema>().namespace('settings')

messaging.on('settings:theme', async () => {
  await initialized
  return await settings.get('theme', 'light')
})

// Run migrations at an application-controlled time before concurrent CRUD.
const initialized = settings.migrate({
  version: 1,
  steps: {
    1: (draft) => {
      if (draft.get('theme') === undefined) draft.set('theme', 'light')
    },
  },
})
void initialized.catch(console.error)
