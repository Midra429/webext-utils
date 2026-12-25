import type {
  SidePanelEvent,
  SidePanelListener,
  SidePanelPageTarget,
  Subscription,
  Unsubscribe,
} from '@midra/webext-utils/side-panel'

import {
  closeSidePanel,
  getSidePanelPage,
  isSidePanelOpen,
  onSidePanelClosed,
  onSidePanelOpened,
  openSidePanel,
  registerSidePanelPage,
  resetSidePanelPage,
  setSidePanelPage,
  startSidePanelBackground,
  toggleSidePanel,
} from '@midra/webext-utils/side-panel'

const opening: Promise<void> = openSidePanel()
void opening
void openSidePanel({ windowId: 2 })
void closeSidePanel()
void toggleSidePanel({ windowId: 2 })
const open: Promise<boolean> = isSidePanelOpen()
void open
void setSidePanelPage('panel.html')
void resetSidePanelPage()
const page: Promise<string> = getSidePanelPage()
void page

const listener: SidePanelListener = (event: SidePanelEvent) => {
  const windowId: number = event.windowId
  const url: string = event.page
  void [windowId, url]
}
const stop: Unsubscribe = onSidePanelOpened(listener)
stop()
onSidePanelClosed(({ windowId }) => void windowId)()

const registration: Subscription = registerSidePanelPage()
const ready: Promise<void> = registration.ready
void ready
registration()

const stopBackground: Unsubscribe = startSidePanelBackground({
  openOnActionClick: true,
  onError: (error) => {
    const code: string = error.code
    void code
  },
})
stopBackground()

// @ts-expect-error tab scope differs between browsers and is not supported
void openSidePanel({ tabId: 1 })
// @ts-expect-error numeric IDs
void openSidePanel({ windowId: '1' })
void setSidePanelPage('panel.html', { tabId: 1 })
void setSidePanelPage('panel.html', { windowId: 2 })
const target: SidePanelPageTarget = { tabId: 1 }
const tabPage: Promise<string> = getSidePanelPage(target)
void tabPage
void resetSidePanelPage({ windowId: 2 })
// @ts-expect-error page targets are exclusive
void setSidePanelPage('panel.html', { tabId: 1, windowId: 2 })
// @ts-expect-error an empty target is not a page target
void getSidePanelPage({})
// @ts-expect-error URL strings only
void setSidePanelPage(null)
// @ts-expect-error listener receives event objects
onSidePanelClosed((value: number) => void value)
// @ts-expect-error boolean option
startSidePanelBackground({ openOnActionClick: 'yes' })
