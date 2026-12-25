import type { ErrorCode } from '../internal/errors'
import type { PopoutRecord } from '../internal/popout-record'
import type { PopoutBounds, PopoutOptions } from './types'

import { asRecord } from '../internal/browser'
import { WebextError } from '../internal/errors'
import { isExtensionUrl, parseUrl } from '../internal/url'
import { BrowserEnvironment } from '../messaging/environment'
import { MessageHub } from '../messaging/hub'
import { failPopout, getPopoutRootUrl } from './options'

export const POPOUT_RPC_NAME = '__webext_utils__popout_rpc_v1'

export type SavedPopoutRecord = Omit<
  PopoutRecord,
  'status' | 'windowId' | 'tabId'
> & {
  status: 'pending' | 'ready'
  windowId?: number
  tabId?: number
  options: PopoutOptions
  bounds: PopoutBounds
}

export type ReadyPopoutRecord = SavedPopoutRecord & {
  status: 'ready'
  windowId: number
  tabId: number
}

/**
 * 拡張機能のページから Background の popout サービスへ RPC を送信します。
 *
 * `PopoutManager` を import しないため、`getCurrentPopout()` 単体利用時に
 * Background 実装や side-panel 実装をバンドルに含めません。
 */
export async function requestPopoutFromPage(
  operation: string,
  value: unknown,
): Promise<ReadyPopoutRecord | undefined> {
  const root = getPopoutRootUrl()
  const currentUrl = parseUrl(globalThis.location?.href)
  if (
    !currentUrl ||
    !isExtensionUrl(currentUrl, root) ||
    !globalThis.document
  ) {
    failPopout('ACCESS_DENIED', 'popout の管理は拡張機能のページでのみ使えます')
  }

  // A pending token page cannot yet be classified as popout. The native own
  // extension URL proves eligibility to call this service, not popout ownership.
  // Use the existing messaging transport with this narrow service-only context.
  const env = new BrowserEnvironment()
  env.context = {
    get: () => ({ kind: 'extension-page', source: 'native' }),
    resolve: () =>
      Promise.resolve({ kind: 'extension-page', source: 'native' }),
  }

  const response = asRecord(
    await new MessageHub(env).send({
      name: POPOUT_RPC_NAME,
      data: { operation, value },
      target: { context: 'background' },
      mode: 'send',
      internal: true,
    }),
  )
  if (response?.ok === true) {
    return response.value as ReadyPopoutRecord | undefined
  }

  const error = asRecord(response?.error)
  if (
    response?.ok !== false ||
    !error ||
    typeof error.code !== 'string' ||
    typeof error.message !== 'string'
  ) {
    failPopout('NATIVE_ERROR', 'popout サービスの応答が不正です')
  }

  const details = asRecord(error.details)
  throw new WebextError(error.code as ErrorCode, 'popout', error.message, {
    ...(error.cause === undefined ? {} : { cause: error.cause }),
    ...(details ? { details } : {}),
  })
}
