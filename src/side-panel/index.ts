/**
 * Chrome の `sidePanel` と Firefox の `sidebarAction` を同じ動作で扱うモジュールです。
 *
 * @module
 */
export type { ErrorCode, WebextErrorOptions } from '../internal/errors'
export type { Subscription, Unsubscribe } from '../internal/types'
export type {
  SidePanelBackgroundOptions,
  SidePanelEvent,
  SidePanelListener,
  SidePanelPageTarget,
  SidePanelWindowOptions,
} from './types'

export { WebextError, isWebextError } from '../internal/errors'
export {
  closeSidePanel,
  isSidePanelOpen,
  openSidePanel,
  toggleSidePanel,
} from './actions'
export { startSidePanelBackground } from './background'
export { onSidePanelClosed, onSidePanelOpened } from './events'
export { getSidePanelPage, resetSidePanelPage, setSidePanelPage } from './page'
export { registerSidePanelPage } from './panel'
