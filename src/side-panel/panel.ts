import type { NativePort } from '../internal/browser'
import type { Subscription } from '../internal/types'

import {
  asRecord,
  getNativeMethod,
  getNativeValue,
  getProperty,
  isValidId,
} from '../internal/browser'
import { isExtensionUrl, parseUrl } from '../internal/url'
import { isTrustedSidePanelSender } from './events'
import {
  callSidePanelNative,
  convertSidePanelError,
  detectNativeApi,
  failSidePanel,
  getSidePanelRoot,
  SIDE_PANEL_PAGE_KEY_PREFIX,
  SIDE_PANEL_PROTOCOL,
} from './native'
import { resolveEffectivePage } from './page'
import {
  getPanelRegistration,
  setPanelRegistration,
  setRegisteredWindowId,
} from './state'

export const SIDE_PANEL_PORT_NAME = `${SIDE_PANEL_PROTOCOL}/panel`

/** Minimum lifetime (ms) of a Port before the panel reconnects it. */
const RECONNECT_AFTER_MS = 1_000

/**
 * 現在のページをサイドパネルとして登録します。
 *
 * サイドパネルとして表示する HTML のスクリプトで、読み込み時に一度だけ呼び出してください。
 * 次の機能が両ブラウザで同じように動くようになります。
 *
 * - `onSidePanelOpened` / `onSidePanelClosed` の通知（Background の `startSidePanelBackground()` も必要）
 * - `isSidePanelOpen` / `toggleSidePanel` による開閉状態の判定
 * - ウィンドウ・タブごとのページ（`setSidePanelPage`）への切り替え
 *
 * パネルに表示するすべてのページで呼び出してください。ページを切り替えると、
 * 切り替え先のページで改めて登録されます（このときは開閉の通知は発生しません）。
 *
 * @returns 登録の解除関数。`ready` はウィンドウを特定して登録が完了すると解決します。
 * @throws {WebextError} 拡張機能のページ以外では `CONTEXT_UNAVAILABLE`、二重登録は `INVALID_ARGUMENT`
 *
 * @example
 * ```ts
 * // panel.ts（サイドパネルのページ）
 * import { registerSidePanelPage } from '@midra/webext-utils/side-panel'
 *
 * registerSidePanelPage()
 * ```
 */
export function registerSidePanelPage(): Subscription {
  const operation = 'registerPage'
  try {
    const extensionRoot = getSidePanelRoot(operation)
    const currentUrl = parseUrl(
      getProperty(getProperty(globalThis, 'location'), 'href'),
    )
    const currentWindow = getProperty(globalThis, 'window') as
      | {
          addEventListener(type: string, listener: () => void): void
          removeEventListener(type: string, listener: () => void): void
        }
      | undefined
    if (
      !currentUrl ||
      !isExtensionUrl(currentUrl, extensionRoot) ||
      !currentWindow
    ) {
      failSidePanel(
        'CONTEXT_UNAVAILABLE',
        operation,
        'registerSidePanelPage() はサイドパネルとして表示している拡張機能のページで呼び出してください',
      )
    }
    if (getPanelRegistration()) {
      failSidePanel(
        'INVALID_ARGUMENT',
        operation,
        'パネルはすでに登録されています',
      )
    }

    const nativeApi = detectNativeApi(operation)
    const addListener = getNativeMethod('runtime', 'onMessage', 'addListener')
    const removeListener = getNativeMethod(
      'runtime',
      'onMessage',
      'removeListener',
    )
    if (!addListener || !removeListener) {
      failSidePanel(
        'UNSUPPORTED_OPERATION',
        operation,
        'runtime.onMessage がありません',
      )
    }

    const page = currentUrl.href
    const location = getProperty(globalThis, 'location') as {
      replace?(url: string): void
    }
    let windowId: number | undefined
    let active = true
    let port: NativePort | undefined
    let routeAttempt = 0

    const reportPresent = () => {
      void callSidePanelNative(operation, ['runtime', 'sendMessage'], {
        protocol: SIDE_PANEL_PROTOCOL,
        version: 1,
        type: 'present',
        windowId,
        page,
      }).catch(() => {
        /* The Background is not listening. */
      })
    }

    // Firefox: one Port to the Background. It disconnects when this document
    // is destroyed, which is how the Background observes the panel closing.
    const connectToBackground = (type: 'opened' | 'present') => {
      const connect = getNativeMethod('runtime', 'connect')
      if (!active || !connect) return
      try {
        const currentPort = connect({
          name: SIDE_PANEL_PORT_NAME,
        }) as NativePort
        const connectedAt = Date.now()
        port = currentPort
        currentPort.onDisconnect.addListener(() => {
          getNativeValue('runtime', 'lastError')
          if (port !== currentPort || !active) return
          port = undefined
          // The Background was stopped while the panel stayed open: reconnect
          // so the restarted Background knows this panel. An immediate
          // disconnect means nothing listens, so do not retry in a loop.
          if (Date.now() - connectedAt >= RECONNECT_AFTER_MS) {
            connectToBackground('present')
          }
        })
        currentPort.postMessage({
          protocol: SIDE_PANEL_PROTOCOL,
          version: 1,
          type,
          windowId,
          page,
        })
      } catch {
        port = undefined
      }
    }

    // Answers isSidePanelOpen() queries (Chrome) and state probes from the Background.
    const onMessage = (
      value: unknown,
      sender: unknown,
      respond: unknown,
    ): undefined => {
      const data = asRecord(value)
      if (
        data?.protocol !== SIDE_PANEL_PROTOCOL ||
        data.version !== 1 ||
        windowId === undefined ||
        !isTrustedSidePanelSender(sender)
      ) {
        return
      }
      if (data.type === 'probe' && nativeApi === 'chrome') {
        reportPresent()
      } else if (
        data.type === 'query' &&
        data.windowId === windowId &&
        typeof respond === 'function'
      ) {
        ;(respond as (reply: boolean) => void)(true)
      }
    }

    // Shows the page set for this window and its active tab (setSidePanelPage).
    // Returns true when this document navigates away.
    const navigateToEffectivePage = async (
      tabId?: number,
    ): Promise<boolean> => {
      if (windowId === undefined || !active) return false
      const attempt = ++routeAttempt
      let targetUrl: string
      try {
        targetUrl = await resolveEffectivePage(operation, windowId, tabId)
      } catch {
        return false
      }
      if (attempt !== routeAttempt || !active || targetUrl === page) {
        return false
      }
      // Firefox: tell the Background that the panel stays open across the
      // navigation, so no closed/opened events are published for it.
      try {
        port?.postMessage({
          protocol: SIDE_PANEL_PROTOCOL,
          version: 1,
          type: 'navigate',
        })
      } catch {
        /* The Background is not connected. */
      }
      location.replace?.(targetUrl)
      return true
    }

    const cleanups: (() => void)[] = []
    const watchNative = (
      path: string[],
      listener: (...args: never[]) => void,
    ) => {
      const add = getNativeMethod(...path, 'addListener')
      const remove = getNativeMethod(...path, 'removeListener')
      if (!add || !remove) return
      add(listener)
      cleanups.push(() => remove(listener))
    }

    const stop = () => {
      if (!active) return
      active = false
      setPanelRegistration(undefined)
      setRegisteredWindowId(undefined)
      currentWindow.removeEventListener('pagehide', stop)
      removeListener(onMessage)
      for (const remove of cleanups.splice(0)) remove()
      const currentPort = port
      port = undefined
      currentPort?.disconnect()
    }

    currentWindow.addEventListener('pagehide', stop)
    addListener(onMessage)

    const ready = (async () => {
      const current = asRecord(
        await callSidePanelNative(operation, ['windows', 'getCurrent']),
      )
      if (!isValidId(current?.id)) {
        failSidePanel(
          'CONTEXT_UNAVAILABLE',
          operation,
          'パネルがウィンドウに属していません',
        )
      }
      if (!active) {
        failSidePanel('TRANSPORT_CLOSED', operation, '登録が解除されました')
      }
      windowId = current.id
      setRegisteredWindowId(current.id)

      watchNative(['tabs', 'onActivated'], (info: unknown) => {
        const data = asRecord(info)
        if (data && data.windowId === windowId && isValidId(data.tabId)) {
          void navigateToEffectivePage(data.tabId)
        }
      })
      watchNative(
        ['storage', 'onChanged'],
        (changes: unknown, area: unknown) => {
          if (
            area === 'session' &&
            Object.keys(asRecord(changes) ?? {}).some((key) =>
              key.startsWith(SIDE_PANEL_PAGE_KEY_PREFIX),
            )
          ) {
            void navigateToEffectivePage()
          }
        },
      )

      // Navigate before announcing, so the first page is not reported.
      if (await navigateToEffectivePage()) return
      if (!active) return
      if (nativeApi === 'firefox') connectToBackground('opened')
      else reportPresent()
    })()

    ready.catch(stop)
    const subscription = Object.assign(stop, { ready })
    setPanelRegistration(subscription)
    return subscription
  } catch (cause) {
    throw convertSidePanelError(operation, cause)
  }
}
