import type { ErrorCode } from '../internal/errors'

import { asRecord, getNativeMethod, isValidId } from '../internal/browser'
import { toClassifiedError, WebextError } from '../internal/errors'
import { getExtensionRootUrl, resolveExtensionPageUrl } from '../internal/url'

export const SIDE_PANEL_PROTOCOL = '@midra/webext-utils/side-panel'
export const SIDE_PANEL_PAGE_KEY_PREFIX = '__webext_utils:side-panel:page:'

export type NativeSidePanelApi = 'chrome' | 'firefox'

export function failSidePanel(
  code: ErrorCode,
  operation: string,
  message: string,
): never {
  throw new WebextError(code, `sidePanel.${operation}`, message)
}

export function convertSidePanelError(
  operation: string,
  cause: unknown,
): WebextError {
  return toClassifiedError(`sidePanel.${operation}`, cause)
}

export function getSidePanelRoot(operation: string): URL {
  return getExtensionRootUrl(`sidePanel.${operation}`)
}

/** Selects the native API. Chrome exposes `sidePanel`, Firefox `sidebarAction`. */
export function detectNativeApi(operation: string): NativeSidePanelApi {
  getSidePanelRoot(operation)
  if (getNativeMethod('sidePanel', 'open')) return 'chrome'
  if (getNativeMethod('sidebarAction', 'open')) return 'firefox'
  return failSidePanel(
    'UNSUPPORTED_OPERATION',
    operation,
    'サイドパネルの API を使えません。Manifest の side_panel / sidebar_action と権限を確認してください',
  )
}

export function callSidePanelNative(
  operation: string,
  path: string[],
  ...args: unknown[]
): Promise<unknown> {
  const method = getNativeMethod(...path)
  if (!method) {
    failSidePanel(
      'UNSUPPORTED_OPERATION',
      operation,
      `${path.join('.')} がありません`,
    )
  }
  try {
    return Promise.resolve(method(...args)).catch((cause) => {
      throw convertSidePanelError(operation, cause)
    })
  } catch (cause) {
    return Promise.reject(convertSidePanelError(operation, cause))
  }
}

export function resolveSidePanelPageUrl(
  value: unknown,
  operation: string,
  fromNative = false,
): URL {
  return resolveExtensionPageUrl(value, `sidePanel.${operation}`, {
    fromNative,
    message: 'サイドパネルのページがこの拡張機能のものではありません',
  })
}

export async function getFocusedWindowId(operation: string): Promise<number> {
  const windowInfo = asRecord(
    await callSidePanelNative(operation, ['windows', 'getLastFocused']),
  )
  if (!isValidId(windowInfo?.id)) {
    failSidePanel(
      'CONTEXT_UNAVAILABLE',
      operation,
      'フォーカスされているブラウザのウィンドウがありません',
    )
  }
  return windowInfo.id
}
