import type { NativePort } from '../internal/browser'
import type { WebextError } from '../internal/errors'
import type { Unsubscribe } from '../internal/types'
import type { SidePanelEventType, SidePanelHub } from './state'
import type {
  SidePanelBackgroundOptions,
  SidePanelEvent,
  SidePanelPageTarget,
} from './types'

import { getContext } from '../context'
import {
  asRecord,
  getNativeMethod,
  getNativeValue,
  isValidId,
} from '../internal/browser'
import { toggleSidePanel } from './actions'
import {
  emitSidePanelEvent,
  isTrustedSidePanelSender,
  parseSidePanelMessage,
} from './events'
import {
  callSidePanelNative,
  convertSidePanelError,
  detectNativeApi,
  failSidePanel,
  resolveSidePanelPageUrl,
  SIDE_PANEL_PROTOCOL,
} from './native'
import { getPageStorageKey, resolveEffectivePage } from './page'
import { SIDE_PANEL_PORT_NAME } from './panel'
import {
  getActiveHub,
  getOpenWindows,
  setActiveHub,
  setOpenWindows,
} from './state'

/** Time (ms) a navigating panel has to reconnect before it counts as closed. */
const TRANSFER_TIMEOUT_MS = 5_000

/**
 * Background でサイドパネルの機能を開始します。
 *
 * Background のスクリプトの最上位で、最初の `await` より前に同期的に呼び出してください
 * （Service Worker / イベントページの再起動ごとに登録が必要です）。
 *
 * - `onSidePanelOpened` / `onSidePanelClosed` の通知を、すべての拡張機能のページへ配信します。
 * - `openOnActionClick: true` で、拡張機能アイコンのクリックでパネルを開閉します。
 * - Background から `toggleSidePanel({ windowId })` を呼んだときも、ユーザー操作内で開閉できます。
 *   ただし Chrome では、Service Worker の起動直後は開閉状態をまだ把握していないため、開いているパネルも閉じずに「開く」として扱います。
 *
 * @returns 登録を解除する関数
 * @throws {WebextError} Background 以外では `CONTEXT_UNAVAILABLE`、二重登録は `INVALID_ARGUMENT`
 *
 * @example
 * ```ts
 * // background.ts
 * import { startSidePanelBackground } from '@midra/webext-utils/side-panel'
 *
 * startSidePanelBackground({ openOnActionClick: true })
 * ```
 */
export function startSidePanelBackground(
  options: SidePanelBackgroundOptions = {},
): Unsubscribe {
  const operation = 'startBackground'
  try {
    const parsedOptions = asRecord(options)
    if (
      !parsedOptions ||
      Object.keys(parsedOptions).some(
        (key) => key !== 'openOnActionClick' && key !== 'onError',
      ) ||
      (parsedOptions.openOnActionClick !== undefined &&
        typeof parsedOptions.openOnActionClick !== 'boolean') ||
      (parsedOptions.onError !== undefined &&
        typeof parsedOptions.onError !== 'function')
    ) {
      failSidePanel(
        'INVALID_ARGUMENT',
        operation,
        'サイドパネルのオプションが不正です',
      )
    }

    if (getContext().kind !== 'background') {
      failSidePanel(
        'CONTEXT_UNAVAILABLE',
        operation,
        'startSidePanelBackground() は Background で呼び出してください',
      )
    }
    if (getActiveHub()) {
      failSidePanel(
        'INVALID_ARGUMENT',
        operation,
        'サイドパネルの Background はすでに起動しています',
      )
    }

    const nativeApi = detectNativeApi(operation)
    const cleanups: (() => void)[] = []
    const listen = (path: string[], listener: (...args: never[]) => void) => {
      const add = getNativeMethod(...path, 'addListener')
      const remove = getNativeMethod(...path, 'removeListener')
      if (!add || !remove) {
        failSidePanel(
          'UNSUPPORTED_OPERATION',
          operation,
          `${path.join('.')} がありません`,
        )
      }
      add(listener)
      cleanups.push(() => remove(listener))
    }

    const trackedWindows = new Set<number>()
    const hub: SidePanelHub = {
      publish(type: SidePanelEventType, event: SidePanelEvent) {
        emitSidePanelEvent(type, event)
        void callSidePanelNative(operation, ['runtime', 'sendMessage'], {
          protocol: SIDE_PANEL_PROTOCOL,
          version: 1,
          type,
          ...event,
        }).catch(() => {
          /* No extension page is listening. */
        })
      },
    }

    try {
      if (nativeApi === 'chrome') {
        setOpenWindows(trackedWindows)
        cleanups.push(() => {
          if (getOpenWindows() === trackedWindows) setOpenWindows(undefined)
        })

        // Chrome's event path drops the query and hash, so the configured
        // page is used to report the same URL as Firefox.
        const openPages = new Map<number, string>()
        /** Pages reported by registered panels (also after a worker restart). */
        const reportedPages = new Map<number, string>()
        /** Windows whose opened event is still resolving its page. */
        const resolvingWindows = new Set<number>()

        const resolveNativePage = (windowId: number, path: unknown) =>
          resolveEffectivePage('event', windowId).catch(
            () => resolveSidePanelPageUrl(path, 'event', true).href,
          )

        const handleNativeEvent =
          (type: SidePanelEventType) => (info: unknown) => {
            const data = asRecord(info)
            if (!isValidId(data?.windowId) || data.tabId !== undefined) return
            const windowId = data.windowId

            if (type === 'closed') {
              trackedWindows.delete(windowId)
              const openPage = openPages.get(windowId)
              const fallbackPage = reportedPages.get(windowId)
              openPages.delete(windowId)
              reportedPages.delete(windowId)

              if (openPage) {
                hub.publish(
                  'closed',
                  Object.freeze({ windowId, page: openPage }),
                )
                return
              }
              // Closed before its opened event was published: stay silent.
              if (resolvingWindows.has(windowId)) return

              // Opened while an earlier worker instance was running.
              void (
                fallbackPage
                  ? Promise.resolve(fallbackPage)
                  : resolveNativePage(windowId, data.path)
              )
                .then((page) => {
                  if (getActiveHub() === hub) {
                    hub.publish('closed', Object.freeze({ windowId, page }))
                  }
                })
                .catch(() => {
                  /* The native path does not belong to this extension. */
                })
              return
            }

            trackedWindows.add(windowId)
            resolvingWindows.add(windowId)
            void resolveNativePage(windowId, data.path)
              .then((page) => {
                if (
                  getActiveHub() !== hub ||
                  !trackedWindows.has(windowId) ||
                  openPages.has(windowId)
                ) {
                  return
                }
                openPages.set(windowId, page)
                hub.publish('opened', Object.freeze({ windowId, page }))
              })
              .catch(() => {
                /* The native path does not belong to this extension. */
              })
              .finally(() => resolvingWindows.delete(windowId))
          }

        listen(['sidePanel', 'onOpened'], handleNativeEvent('opened'))
        listen(['sidePanel', 'onClosed'], handleNativeEvent('closed'))
        listen(['windows', 'onRemoved'], (windowId: unknown) => {
          if (!isValidId(windowId)) return
          trackedWindows.delete(windowId)
          reportedPages.delete(windowId)
        })
        listen(
          ['runtime', 'onMessage'],
          (data: unknown, sender: unknown, respond: unknown) => {
            if (!isTrustedSidePanelSender(sender)) return
            // Registered panels report their window after a worker restart,
            // and their page after switching to a window or tab page.
            const received = parseSidePanelMessage(data, ['present'])
            if (received) {
              const { windowId, page } = received.event
              trackedWindows.add(windowId)
              reportedPages.set(windowId, page)
              if (openPages.has(windowId)) openPages.set(windowId, page)
            }
            // isSidePanelOpen() from other pages: only a known open window is
            // answered, so a registered panel can still answer when this state is stale.
            const query = asRecord(data)
            if (
              query?.protocol === SIDE_PANEL_PROTOCOL &&
              query.type === 'query' &&
              isValidId(query.windowId) &&
              trackedWindows.has(query.windowId) &&
              typeof respond === 'function'
            ) {
              ;(respond as (reply: boolean) => void)(true)
            }
          },
        )

        void callSidePanelNative(operation, ['runtime', 'sendMessage'], {
          protocol: SIDE_PANEL_PROTOCOL,
          version: 1,
          type: 'probe',
        }).catch(() => {
          /* No panel is open. */
        })
      } else {
        const pendingTransfers = new Map<
          number,
          ReturnType<typeof setTimeout>
        >()
        cleanups.push(() => {
          for (const timer of pendingTransfers.values()) clearTimeout(timer)
          pendingTransfers.clear()
        })

        listen(['runtime', 'onConnect'], (value: unknown) => {
          const port = value as NativePort & { sender?: unknown }
          if (asRecord(port)?.name !== SIDE_PANEL_PORT_NAME) return
          if (!isTrustedSidePanelSender(port.sender)) {
            port.disconnect()
            return
          }

          let panelEvent: SidePanelEvent | undefined
          let isNavigating = false

          port.onMessage.addListener((data) => {
            const record = asRecord(data)
            if (
              record?.protocol === SIDE_PANEL_PROTOCOL &&
              record.type === 'navigate'
            ) {
              isNavigating = true
              return
            }
            const received = parseSidePanelMessage(data, ['opened', 'present'])
            if (!received || panelEvent) return
            panelEvent = received.event

            // The page that this panel navigated to: no new opened event.
            const transferTimer = pendingTransfers.get(panelEvent.windowId)
            if (transferTimer) {
              clearTimeout(transferTimer)
              pendingTransfers.delete(panelEvent.windowId)
              return
            }
            if (received.type === 'opened') {
              hub.publish('opened', panelEvent)
            }
          })

          port.onDisconnect.addListener(() => {
            getNativeValue('runtime', 'lastError')
            const closedEvent = panelEvent
            panelEvent = undefined
            if (!closedEvent || getActiveHub() !== hub) return
            if (!isNavigating) {
              hub.publish('closed', closedEvent)
              return
            }
            // Wait for the next page of the same panel to connect.
            clearTimeout(pendingTransfers.get(closedEvent.windowId))
            pendingTransfers.set(
              closedEvent.windowId,
              setTimeout(() => {
                pendingTransfers.delete(closedEvent.windowId)
                if (getActiveHub() === hub) hub.publish('closed', closedEvent)
              }, TRANSFER_TIMEOUT_MS),
            )
          })
        })
      }

      // Window and tab pages are removed with their window or tab.
      if (getNativeMethod('storage', 'session', 'remove')) {
        const forgetPage = (target: SidePanelPageTarget) =>
          void callSidePanelNative(
            operation,
            ['storage', 'session', 'remove'],
            getPageStorageKey(target),
          ).catch(() => {
            /* Removed with the browser session. */
          })
        listen(['tabs', 'onRemoved'], (tabId: unknown) => {
          if (isValidId(tabId)) forgetPage({ tabId })
        })
        listen(['windows', 'onRemoved'], (windowId: unknown) => {
          if (isValidId(windowId)) forgetPage({ windowId })
        })
      }

      if (parsedOptions.openOnActionClick === true) {
        const onError = parsedOptions.onError as
          ((error: WebextError) => void) | undefined
        const reportError = (cause: unknown) => {
          try {
            onError?.(convertSidePanelError('toggle', cause))
          } catch {
            /* Independent observer. */
          }
        }
        listen(['action', 'onClicked'], (tab: unknown) => {
          const windowId = asRecord(tab)?.windowId
          toggleSidePanel(isValidId(windowId) ? { windowId } : undefined).catch(
            reportError,
          )
        })
      }
    } catch (cause) {
      for (const stop of cleanups.reverse()) stop()
      throw cause
    }

    setActiveHub(hub)
    let active = true
    return () => {
      if (!active) return
      active = false
      if (getActiveHub() === hub) setActiveHub(undefined)
      for (const stop of cleanups.reverse()) stop()
    }
  } catch (cause) {
    throw convertSidePanelError(operation, cause)
  }
}
