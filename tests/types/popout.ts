import type { PopoutHandle, PopoutTab } from '@midra/webext-utils/popout'

import { createMessaging } from '@midra/webext-utils/messaging'
import {
  closePopout,
  getCurrentPopout,
  getPopout,
  openPopout,
  startPopoutBackground,
} from '@midra/webext-utils/popout'

const handle: PopoutHandle = await openPopout({
  source: 'side-panel',
  associatedTabId: 7,
  width: 480,
  height: 720,
  reuseKey: 'inspector',
})
const tab: PopoutTab = await handle.getTab()
const url: string | undefined = tab.url
const exists: boolean = await handle.tabExists()
const current: PopoutHandle | undefined = await getCurrentPopout()
const saved: PopoutHandle | undefined = await getPopout(1)
const stop: () => void = startPopoutBackground()
await closePopout(1)
await handle.activateTab()
await handle.close()

const messaging = createMessaging<{ title: () => string }>()
const title: string = await messaging
  .to(handle.associatedTabTarget({ world: 'MAIN', documentId: 'doc' }))
  .send('title')
void [url, exists, current, saved, stop, title]

if (handle.originalUiClose.status === 'failed') {
  const code: string = handle.originalUiClose.error.code
  void code
}
// @ts-expect-error source required
void openPopout({ page: 'ui.html' })
// @ts-expect-error source is closed union
void openPopout({ source: 'options' })
void openPopout({
  source: 'popup',
  // @ts-expect-error source target is exclusive
  sourceTarget: { tabId: 1, windowId: 2 },
})
void openPopout({
  source: 'popup',
  sourceTarget: { tabId: 42 },
  closeOriginal: true,
})
// @ts-expect-error a side panel cannot be closed after opening a popout
void openPopout({ source: 'side-panel', closeOriginal: true })
// @ts-expect-error side panel pages are global
void openPopout({ source: 'side-panel', sourceTarget: { tabId: 1 } })
// @ts-expect-error the old camelCase name is not accepted
void openPopout({ source: 'sidePanel' })
// @ts-expect-error moving an existing tab is not exposed
void openPopout({ source: 'popup', tabId: 1 })
// @ts-expect-error IDs are numeric
void getPopout('1')
// @ts-expect-error bounds are readonly
handle.bounds.width = 100
// @ts-expect-error association is readonly
handle.associatedTabId = 1
// @ts-expect-error world union
handle.associatedTabTarget({ world: 'other' })
// @ts-expect-error frame IDs numeric
handle.associatedTabTarget({ frameId: '0' })
// @ts-expect-error target does not take a replacement tab
handle.associatedTabTarget({ tabId: 1 })
