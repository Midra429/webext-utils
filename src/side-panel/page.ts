import type { SidePanelPageTarget } from './types'

import { asRecord, getNativeMethod, isValidId } from '../internal/browser'
import {
  callSidePanelNative,
  convertSidePanelError,
  detectNativeApi,
  failSidePanel,
  resolveSidePanelPageUrl,
  SIDE_PANEL_PAGE_KEY_PREFIX,
} from './native'

/*
 * The global page uses the native setting. Window and tab pages are kept in
 * storage.session and applied by the registered panel page itself (it navigates
 * to the page for its window and active tab), because Chrome has no window
 * setting and its tab setting also makes the open state per tab.
 */

export function getPageStorageKey(target: SidePanelPageTarget): string {
  return target.tabId !== undefined
    ? `${SIDE_PANEL_PAGE_KEY_PREFIX}tab:${target.tabId}`
    : `${SIDE_PANEL_PAGE_KEY_PREFIX}window:${target.windowId}`
}

function parsePageTarget(
  value: unknown,
  operation: string,
): SidePanelPageTarget | undefined {
  if (value === undefined) return undefined
  const record = asRecord(value)
  const keys = record ? Object.keys(record) : []
  if (
    record &&
    keys.length === 1 &&
    (keys[0] === 'windowId' || keys[0] === 'tabId') &&
    isValidId(record[keys[0]])
  ) {
    return keys[0] === 'windowId'
      ? { windowId: record.windowId as number }
      : { tabId: record.tabId as number }
  }
  return failSidePanel(
    'INVALID_ARGUMENT',
    operation,
    '{ windowId } か { tabId } の形で、0 以上の整数を指定してください',
  )
}

function getSessionMethod(operation: string, method: 'get' | 'set' | 'remove') {
  if (!getNativeMethod('storage', 'session', method)) {
    failSidePanel(
      'PERMISSION_DENIED',
      operation,
      'ウィンドウ・タブごとのページには "storage" 権限が必要です',
    )
  }
  return (value: unknown) =>
    callSidePanelNative(operation, ['storage', 'session', method], value)
}

function getManifestDefaultPage(operation: string): URL {
  const manifest = asRecord(getNativeMethod('runtime', 'getManifest')?.())
  const path =
    asRecord(manifest?.side_panel)?.default_path ??
    asRecord(manifest?.sidebar_action)?.default_panel
  if (typeof path !== 'string' || !path) {
    failSidePanel(
      'CONTEXT_UNAVAILABLE',
      operation,
      'Manifest に既定のサイドパネルのページが定義されていません',
    )
  }
  return resolveSidePanelPageUrl(path, operation, true)
}

/** Reads saved pages. Invalid values are ignored. */
async function readSavedPages(
  operation: string,
  keys: string[],
): Promise<Record<string, string>> {
  const values = asRecord(await getSessionMethod(operation, 'get')(keys)) ?? {}
  const result = Object.create(null) as Record<string, string>
  for (const key of keys) {
    if (!Object.hasOwn(values, key)) continue
    try {
      result[key] = resolveSidePanelPageUrl(values[key], operation, true).href
    } catch {
      /* Not a page of this extension. */
    }
  }
  return result
}

async function writeGlobalPage(url: URL, operation: string): Promise<void> {
  if (detectNativeApi(operation) === 'chrome') {
    await callSidePanelNative(operation, ['sidePanel', 'setOptions'], {
      path: `${url.pathname.slice(1)}${url.search}${url.hash}`,
      enabled: true,
    })
  } else {
    await callSidePanelNative(operation, ['sidebarAction', 'setPanel'], {
      panel: url.href,
    })
  }
}

async function readGlobalPage(operation: string): Promise<string> {
  let rawPath: unknown
  if (detectNativeApi(operation) === 'chrome') {
    const options = asRecord(
      await callSidePanelNative(operation, ['sidePanel', 'getOptions'], {}),
    )
    if (!options) {
      failSidePanel(
        'NATIVE_ERROR',
        operation,
        'ブラウザから取得したパネルの設定が不正です',
      )
    }
    rawPath = options.path
  } else {
    rawPath = await callSidePanelNative(
      operation,
      ['sidebarAction', 'getPanel'],
      {},
    )
  }
  if (rawPath === undefined || rawPath === '') {
    return getManifestDefaultPage(operation).href
  }
  return resolveSidePanelPageUrl(rawPath, operation, true).href
}

/** The page shown in a window: active tab > window > global. */
export async function resolveEffectivePage(
  operation: string,
  windowId: number,
  tabId?: number,
): Promise<string> {
  let effectiveTabId = tabId
  if (effectiveTabId === undefined) {
    const tabs = await callSidePanelNative(operation, ['tabs', 'query'], {
      active: true,
      windowId,
    })
    const activeTabId = Array.isArray(tabs) ? asRecord(tabs[0])?.id : undefined
    if (isValidId(activeTabId)) effectiveTabId = activeTabId
  }

  const keys = [
    ...(effectiveTabId === undefined
      ? []
      : [getPageStorageKey({ tabId: effectiveTabId })]),
    getPageStorageKey({ windowId }),
  ]
  const saved = await readSavedPages(operation, keys)
  for (const key of keys) {
    if (saved[key]) return saved[key]
  }
  return await readGlobalPage(operation)
}

/**
 * サイドパネルに表示するページを変更します。
 *
 * - `target` を省略: 全ウィンドウ共通のページ
 * - `{ windowId }`: そのウィンドウだけのページ
 * - `{ tabId }`: そのタブがアクティブなときだけのページ
 *
 * 優先順位は「タブ > ウィンドウ > 全体」です。開いているパネルにも反映されます。
 * パスは拡張機能のルートからの相対パス、またはこの拡張機能の絶対 URL で指定します。
 * クエリとハッシュは保持します。
 *
 * ウィンドウ・タブごとのページは、パネル側のページで `registerSidePanelPage()` を呼んでいる場合に反映され、
 * Manifest の `storage` 権限が必要です。
 *
 * @param path 例: `'panel.html'`, `'panel.html?view=detail'`
 * @param target ページを設定する対象
 * @throws {WebextError} 他サイト・他の拡張機能の URL は `INVALID_ARGUMENT`
 *
 * @example
 * ```ts
 * import { setSidePanelPage } from '@midra/webext-utils/side-panel'
 *
 * await setSidePanelPage('panel.html')
 * await setSidePanelPage('panel.html?view=tab', { tabId: 42 })
 * ```
 */
export async function setSidePanelPage(
  path: string,
  target?: SidePanelPageTarget,
): Promise<void> {
  try {
    const scope = parsePageTarget(target, 'setPage')
    const url = resolveSidePanelPageUrl(path, 'setPage')
    if (scope) {
      await getSessionMethod(
        'setPage',
        'set',
      )({
        [getPageStorageKey(scope)]: url.href,
      })
    } else {
      await writeGlobalPage(url, 'setPage')
    }
  } catch (cause) {
    throw convertSidePanelError('setPage', cause)
  }
}

/**
 * {@link setSidePanelPage} の設定を取り消します。
 *
 * - `target` を省略: 全体のページを Manifest の既定値に戻す
 *   （Chrome は `side_panel.default_path`、Firefox は `sidebar_action.default_panel`）
 * - `{ windowId }` / `{ tabId }`: その対象のページ設定を削除し、上位の設定に従う
 */
export async function resetSidePanelPage(
  target?: SidePanelPageTarget,
): Promise<void> {
  try {
    const scope = parsePageTarget(target, 'resetPage')
    if (scope) {
      await getSessionMethod('resetPage', 'remove')(getPageStorageKey(scope))
    } else if (detectNativeApi('resetPage') === 'firefox') {
      await callSidePanelNative('resetPage', ['sidebarAction', 'setPanel'], {
        panel: null,
      })
    } else {
      await writeGlobalPage(getManifestDefaultPage('resetPage'), 'resetPage')
    }
  } catch (cause) {
    throw convertSidePanelError('resetPage', cause)
  }
}

/**
 * サイドパネルに表示するページの絶対 URL を返します。
 *
 * - `target` を省略: 全体のページ
 * - `{ windowId }`: そのウィンドウのページ（ウィンドウ > 全体）
 * - `{ tabId }`: そのタブがアクティブなときのページ（タブ > タブのウィンドウ > 全体）
 *
 * パネルが開いているかどうかは表しません（`isSidePanelOpen()` を使ってください）。
 *
 * @example
 * ```ts
 * import { getSidePanelPage } from '@midra/webext-utils/side-panel'
 *
 * const page = await getSidePanelPage({ tabId: 42 })
 * // 'chrome-extension://<id>/panel.html?view=tab'
 * ```
 */
export async function getSidePanelPage(
  target?: SidePanelPageTarget,
): Promise<string> {
  try {
    const scope = parsePageTarget(target, 'getPage')
    if (!scope) return await readGlobalPage('getPage')
    if (scope.windowId !== undefined) {
      const storageKey = getPageStorageKey(scope)
      return (
        (await readSavedPages('getPage', [storageKey]))[storageKey] ??
        (await readGlobalPage('getPage'))
      )
    }
    const tab = asRecord(
      await callSidePanelNative('getPage', ['tabs', 'get'], scope.tabId),
    )
    if (!isValidId(tab?.windowId)) {
      failSidePanel(
        'TAB_NOT_FOUND',
        'getPage',
        'タブがウィンドウに属していません',
      )
    }
    return await resolveEffectivePage('getPage', tab.windowId, scope.tabId)
  } catch (cause) {
    throw convertSidePanelError('getPage', cause)
  }
}
