/**
 * ポップアップやサイドパネルと同じ HTML を、独立したウィンドウ（popout）で開くモジュールです。
 *
 * @module
 */
import type { ContextInfo } from '../context'
import type { Unsubscribe } from '../internal/types'
import type { OriginalUiClose, PopoutHandle, PopoutOptions } from './types'

import { resolveContext } from '../context'
import { asRecord, getNativeMethod, isValidId } from '../internal/browser'
import { parsePopoutToken, stripPopoutParam } from '../internal/popout-record'
import { isExtensionUrl, parseUrl } from '../internal/url'
import { createPopoutHandle } from './handle'
import { currentPopoutManager, requestPopout } from './manager'
import {
  assertPopoutId,
  callPopoutNative,
  convertPopoutError,
  failPopout,
  parsePopoutOptions,
} from './options'
import { requestPopoutFromPage } from './rpc'

export type { ErrorCode, WebextErrorOptions } from '../internal/errors'
export type { Subscription, Unsubscribe } from '../internal/types'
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
} from './types'

export { WebextError, isWebextError } from '../internal/errors'

/** Closes the calling Action Popup. Only popups can be closed in every browser. */
function closeCallingPopup(context: ContextInfo | undefined): OriginalUiClose {
  if (context?.kind !== 'popup') return { status: 'unsupported' }
  try {
    if (typeof globalThis.window?.close !== 'function') {
      return { status: 'unsupported' }
    }
    globalThis.window.close()
    return globalThis.window.closed
      ? { status: 'closed' }
      : { status: 'unsupported' }
  } catch (cause) {
    return { status: 'failed', error: convertPopoutError(cause) }
  }
}

const closeManagedWindow = async (windowId: number, token: string) => {
  await requestPopout('close', { windowId, token })
}

const closeCurrentPageWindow = async (windowId: number, token: string) => {
  await requestPopoutFromPage('close', { windowId, token })
}

/**
 * popout ウィンドウを開きます。
 *
 * 拡張機能のページと Background から呼び出せます。Background で
 * `startPopoutBackground()` の登録が必要です。
 *
 * @throws {WebextError} ページを特定できない場合は `CONTEXT_UNAVAILABLE`、引数が不正なら `INVALID_ARGUMENT`
 *
 * @example
 * ```ts
 * import { openPopout } from '@midra/webext-utils/popout'
 *
 * const handle = await openPopout({
 *   source: 'side-panel',
 *   associatedTabId: 42,
 *   reuseKey: 'inspector-42',
 * })
 * console.log(handle.windowId)
 * ```
 */
export async function openPopout(value: PopoutOptions): Promise<PopoutHandle> {
  const parsedOptions = parsePopoutOptions(value)
  let callerContext: ContextInfo | undefined
  let originalFailure: OriginalUiClose | undefined

  if (parsedOptions.closeOriginal) {
    try {
      callerContext = await resolveContext()
    } catch (cause) {
      originalFailure = { status: 'failed', error: convertPopoutError(cause) }
    }
  }

  const record = await requestPopout('open', parsedOptions)
  if (!record) failPopout('NATIVE_ERROR', 'popout の作成結果を取得できません')

  return createPopoutHandle(
    record,
    closeManagedWindow,
    originalFailure ??
      (parsedOptions.closeOriginal
        ? closeCallingPopup(callerContext)
        : undefined),
  )
}

/**
 * ウィンドウ ID から popout のハンドルを取得します。
 *
 * @returns このライブラリで開いた popout でなければ `undefined`
 */
export async function getPopout(
  windowId: number,
): Promise<PopoutHandle | undefined> {
  assertPopoutId(windowId)
  const record = await requestPopout('get', { windowId })
  return record ? createPopoutHandle(record, closeManagedWindow) : undefined
}

/**
 * 現在のページが popout として開かれている場合、そのハンドルを返します。
 *
 * ポップアップ・サイドパネルと popout で同じ HTML を使う場合に、表示形態を判別できます。
 *
 * @returns popout でなければ `undefined`
 *
 * @example
 * ```ts
 * import { getCurrentPopout } from '@midra/webext-utils/popout'
 *
 * const current = await getCurrentPopout()
 * if (current) document.body.classList.add('popout')
 * ```
 */
export async function getCurrentPopout(): Promise<PopoutHandle | undefined> {
  if (
    !globalThis.window ||
    globalThis.window.top !== globalThis.window ||
    !globalThis.location
  ) {
    return undefined
  }
  const url = new URL(globalThis.location.href)
  const base = parseUrl(getNativeMethod('runtime', 'getURL')?.(''))
  if (!base || !isExtensionUrl(url, base)) return undefined
  const token = parsePopoutToken(url)
  if (!token) return undefined

  const tab = asRecord(await callPopoutNative(['tabs', 'getCurrent']))
  if (!isValidId(tab?.id) || !isValidId(tab.windowId)) return undefined

  const record = await requestPopoutFromPage('get', { windowId: tab.windowId })
  return record &&
    record.token === token &&
    record.tabId === tab.id &&
    record.page === stripPopoutParam(url)
    ? createPopoutHandle(record, closeCurrentPageWindow)
    : undefined
}

/**
 * popout ウィンドウを閉じます。このライブラリで開いた popout 以外には何もしません。
 */
export async function closePopout(windowId: number): Promise<void> {
  assertPopoutId(windowId)
  await requestPopout('close', { windowId })
}

/**
 * Background で popout の管理を開始します。
 *
 * Background のスクリプトの最上位で、最初の `await` より前に呼び出してください。
 * 内部で必要なメッセージルーターが未起動の場合は自動的に確保します。
 *
 * @returns 登録を解除する関数
 */
export function startPopoutBackground(): Unsubscribe {
  return currentPopoutManager().startBackground()
}
