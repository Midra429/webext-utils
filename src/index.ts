/**
 * Chrome・Firefox の Manifest V3 拡張機能向けユーティリティです。
 *
 * 各機能はサブパスからも import できます（`@midra/webext-utils/messaging` など）。
 *
 * @module
 */

export type {
  ContentScriptWorld,
  ContextInfo,
  ContextKind,
  ContextMetadata,
  ContextRegistration,
  ContextSource,
  ViewKind,
} from './context'
export type { ErrorCode, WebextErrorOptions } from './internal/errors'
export type { JsonValue } from './internal/json'
export type { Subscription, Unsubscribe } from './internal/types'
export type {
  BackgroundTarget,
  ContentScriptTarget,
  ContentScriptTargetOptions,
  Delivery,
  MessageData,
  MessageHandler,
  MessageMap,
  MessageName,
  MessageResponse,
  MessageSender,
  MessageTarget,
  MessagingClient,
  MessagingOptions,
  NotificationName,
  NotificationReport,
  PageBridge,
  PageBridgeOptions,
  PageMessageRule,
  ResolvedMessages,
  ScopedMessagingClient,
  TargetSendOptions,
  ViewTarget,
  ViewTargetContext,
  ViewTargetOptions,
} from './messaging'
export type {
  OriginalUiClose,
  PopoutBaseOptions,
  PopoutBounds,
  PopoutHandle,
  PopoutOptions,
  PopoutSource,
  PopoutSourceTarget,
  PopoutTab,
  PopoutTabTargetOptions,
  PopupPopoutOptions,
  SidePanelPopoutOptions,
} from './popout'
export type {
  SidePanelBackgroundOptions,
  SidePanelEvent,
  SidePanelListener,
  SidePanelPageTarget,
  SidePanelWindowOptions,
} from './side-panel'
export type {
  MigrationDraft,
  MigrationPlan,
  MigrationResult,
  MigrationStep,
  PageStoragePolicy,
  StorageArea,
  StorageBackgroundOptions,
  StorageChange,
  StorageClient,
  StorageKey,
  StorageNamespace,
  StorageOptions,
  StoragePrefix,
  StorageSchema,
  StorageSubscription,
  StorageValidators,
  StorageWatchOptions,
  UnknownStorageChange,
} from './storage'

export { getContext, registerContext, resolveContext } from './context'
export { WebextError, isWebextError } from './internal/errors'
export { createMessaging, startMessagingBackground, targets } from './messaging'
export {
  closePopout,
  getCurrentPopout,
  getPopout,
  openPopout,
  startPopoutBackground,
} from './popout'
export {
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
} from './side-panel'
export { createStorage, startStorageBackground } from './storage'
