import type { Unsubscribe } from '../internal/types'
import type { SidePanelEventType } from './state'
import type { SidePanelEvent, SidePanelListener } from './types'

import {
  asRecord,
  getNativeMethod,
  getNativeValue,
  isValidId,
} from '../internal/browser'
import { isExtensionUrl, parseUrl } from '../internal/url'
import {
  convertSidePanelError,
  failSidePanel,
  getSidePanelRoot,
  resolveSidePanelPageUrl,
  SIDE_PANEL_PROTOCOL,
} from './native'

const listeners = {
  opened: new Set<SidePanelListener>(),
  closed: new Set<SidePanelListener>(),
}

let removeMessageListener: (() => void) | undefined

export function emitSidePanelEvent(
  type: SidePanelEventType,
  event: SidePanelEvent,
): void {
  for (const listener of [...listeners[type]]) {
    try {
      listener(event)
    } catch {
      /* Listeners are independent. */
    }
  }
}

/** Accepts messages only from this extension's own pages and Background. */
export function isTrustedSidePanelSender(sender: unknown): boolean {
  const from = asRecord(sender)
  if (!from || from.id !== getNativeValue('runtime', 'id')) return false
  // Content Scripts run on web pages; extension pages (also those in tabs)
  // and the Background have an extension URL.
  const url = parseUrl(from.url)
  const root = parseUrl(getNativeMethod('runtime', 'getURL')?.(''))
  return url !== undefined && root !== undefined && isExtensionUrl(url, root)
}

export function parseSidePanelMessage(
  value: unknown,
  allowedTypes: readonly string[],
): { type: string; event: SidePanelEvent } | undefined {
  const data = asRecord(value)
  if (
    data?.protocol !== SIDE_PANEL_PROTOCOL ||
    data.version !== 1 ||
    typeof data.type !== 'string' ||
    !allowedTypes.includes(data.type) ||
    !isValidId(data.windowId)
  ) {
    return undefined
  }
  try {
    const page = resolveSidePanelPageUrl(data.page, 'event', true).href
    return {
      type: data.type,
      event: Object.freeze({ windowId: data.windowId, page }),
    }
  } catch {
    return undefined
  }
}

function subscribeSidePanelEvent(
  type: SidePanelEventType,
  listener: SidePanelListener,
): Unsubscribe {
  const operation = type === 'opened' ? 'onOpened' : 'onClosed'
  try {
    getSidePanelRoot(operation)
    if (typeof listener !== 'function') {
      failSidePanel(
        'INVALID_ARGUMENT',
        operation,
        'リスナーには関数を指定してください',
      )
    }

    if (!removeMessageListener) {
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
      const onMessage = (value: unknown, sender: unknown) => {
        const received = parseSidePanelMessage(value, ['opened', 'closed'])
        if (received && isTrustedSidePanelSender(sender)) {
          emitSidePanelEvent(
            received.type as SidePanelEventType,
            received.event,
          )
        }
      }
      addListener(onMessage)
      removeMessageListener = () => removeListener(onMessage)
    }

    const wrapped: SidePanelListener = (event) => listener(event)
    listeners[type].add(wrapped)

    let active = true
    return () => {
      if (!active) return
      active = false
      listeners[type].delete(wrapped)
      if (listeners.opened.size === 0 && listeners.closed.size === 0) {
        removeMessageListener?.()
        removeMessageListener = undefined
      }
    }
  } catch (cause) {
    throw convertSidePanelError(operation, cause)
  }
}

/**
 * サイドパネルが開いたときに呼ばれるリスナーを登録します。
 *
 * Background と拡張機能のページ（ポップアップ・タブ・サイドパネル）で使えます。
 * 通知には、Background での `startSidePanelBackground()` と、パネル側のページでの
 * `registerSidePanelPage()` が必要です（両ブラウザで同じ仕組みにするため）。
 *
 * @returns リスナーを解除する関数
 *
 * @example
 * ```ts
 * import { onSidePanelOpened } from '@midra/webext-utils/side-panel'
 *
 * onSidePanelOpened(({ windowId, page }) => {
 *   console.log('opened', windowId, page)
 * })
 * ```
 */
export function onSidePanelOpened(listener: SidePanelListener): Unsubscribe {
  return subscribeSidePanelEvent('opened', listener)
}

/**
 * サイドパネルが閉じたときに呼ばれるリスナーを登録します。
 *
 * パネルを閉じた・別のパネルに切り替えた・ウィンドウを閉じたなど、
 * パネルのページが破棄されたときに通知されます。条件は {@link onSidePanelOpened} と同じです。
 *
 * @returns リスナーを解除する関数
 */
export function onSidePanelClosed(listener: SidePanelListener): Unsubscribe {
  return subscribeSidePanelEvent('closed', listener)
}
