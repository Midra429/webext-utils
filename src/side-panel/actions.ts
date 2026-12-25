import type { SidePanelWindowOptions } from './types'

import { asRecord, isValidId } from '../internal/browser'
import {
  callSidePanelNative,
  convertSidePanelError,
  detectNativeApi,
  failSidePanel,
  getFocusedWindowId,
  SIDE_PANEL_PROTOCOL,
} from './native'
import { getOpenWindows, getRegisteredWindowId } from './state'

const SETTLE_ATTEMPTS = 40
const SETTLE_INTERVAL_MS = 25

function parseWindowOptions(
  value: unknown,
  operation: string,
): number | undefined {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (
    !record ||
    Object.keys(record).some((key) => key !== 'windowId') ||
    (record.windowId !== undefined && !isValidId(record.windowId))
  ) {
    failSidePanel(
      'INVALID_ARGUMENT',
      operation,
      '{ windowId?: number } の形で、0 以上の整数を指定してください',
    )
  }
  return record.windowId
}

/**
 * Chrome reports side panel contexts with `windowId: -1`, so the window of an
 * open panel is asked from the panel pages that called registerSidePanelPage().
 */
async function isChromePanelOpen(windowId: number): Promise<boolean> {
  if (getRegisteredWindowId() === windowId || getOpenWindows()?.has(windowId)) {
    return true
  }
  const contexts = await callSidePanelNative(
    'isOpen',
    ['runtime', 'getContexts'],
    {
      contextTypes: ['SIDE_PANEL'],
    },
  )
  if (!Array.isArray(contexts)) {
    failSidePanel(
      'NATIVE_ERROR',
      'isOpen',
      'runtime.getContexts の結果が不正です',
    )
  }
  if (contexts.length === 0) return false

  const windowIds = contexts.map((context) => asRecord(context)?.windowId)
  if (windowIds.every(isValidId)) return windowIds.includes(windowId)

  try {
    const answer = await callSidePanelNative(
      'isOpen',
      ['runtime', 'sendMessage'],
      {
        protocol: SIDE_PANEL_PROTOCOL,
        version: 1,
        type: 'query',
        windowId,
      },
    )
    return answer === true
  } catch {
    // No registered panel answered.
    return false
  }
}

async function queryOpenState(windowId: number): Promise<boolean> {
  if (detectNativeApi('isOpen') === 'chrome') {
    return await isChromePanelOpen(windowId)
  }
  const result = await callSidePanelNative(
    'isOpen',
    ['sidebarAction', 'isOpen'],
    { windowId },
  )
  if (typeof result !== 'boolean') {
    failSidePanel(
      'NATIVE_ERROR',
      'isOpen',
      'ブラウザから取得したサイドバーの状態が不正です',
    )
  }
  return result
}

function invokeChromeChange(
  operation: 'open' | 'close',
  windowId: number,
): Promise<void> {
  return callSidePanelNative(operation, ['sidePanel', operation], {
    windowId,
  }).then(() => {
    const trackedWindows = getOpenWindows()
    if (operation === 'open') trackedWindows?.add(windowId)
    else trackedWindows?.delete(windowId)
  })
}

/**
 * Waits until isSidePanelOpen() reports the new state. Native calls may resolve
 * before the panel document is created or destroyed (Chrome); this makes
 * open/close complete at the same point in every browser.
 */
async function waitUntilSettled(
  operation: string,
  windowId: number | undefined,
  expected: boolean | undefined,
): Promise<void> {
  try {
    const resolvedWindowId = windowId ?? (await getFocusedWindowId(operation))
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
      const currentState = await queryOpenState(resolvedWindowId)
      if (expected === undefined ? true : currentState === expected) return
      await new Promise((resolve) => setTimeout(resolve, SETTLE_INTERVAL_MS))
    }
  } catch {
    /* The native operation itself succeeded. */
  }
}

/**
 * Opens or closes the panel. The native call starts before any await whenever
 * possible so the user gesture is kept: always in Firefox, and in Chrome when
 * the window (and, for toggle, its state) is known synchronously.
 */
function performStateChange(
  operation: 'open' | 'close' | 'toggle',
  options?: SidePanelWindowOptions,
): Promise<void> {
  try {
    const windowId = parseWindowOptions(options, operation)
    if (detectNativeApi(operation) === 'firefox') {
      const expected = operation === 'toggle' ? undefined : operation === 'open'
      return callSidePanelNative(operation, ['sidebarAction', operation]).then(
        () => waitUntilSettled(operation, windowId, expected),
      )
    }

    const executeChrome = (next: 'open' | 'close', id: number) =>
      invokeChromeChange(next, id).then(() =>
        waitUntilSettled(operation, id, next === 'open'),
      )

    if (windowId !== undefined && operation !== 'toggle') {
      return executeChrome(operation, windowId)
    }

    const trackedWindows = getOpenWindows()
    if (windowId !== undefined && trackedWindows) {
      return executeChrome(
        trackedWindows.has(windowId) ? 'close' : 'open',
        windowId,
      )
    }

    return (async () => {
      const id = windowId ?? (await getFocusedWindowId(operation))
      const next =
        operation !== 'toggle'
          ? operation
          : (await isChromePanelOpen(id))
            ? 'close'
            : 'open'
      await executeChrome(next, id)
    })()
  } catch (cause) {
    return Promise.reject(convertSidePanelError(operation, cause))
  }
}

/**
 * サイドパネルを開きます。
 *
 * **ユーザー操作（クリック・キーボードショートカット・コンテキストメニューなど）の処理内で、
 * `await` を挟まずに呼び出してください。** ブラウザはユーザー操作の外での開閉を拒否します
 * （`USER_GESTURE_REQUIRED`）。
 *
 * 既に開いている場合は何もしません。完了した時点で、{@link isSidePanelOpen} は `true` を返します
 * （ブラウザへの反映を最大 1 秒待ちます）。
 *
 * @param options 対象ウィンドウ。省略時はユーザーが操作中のウィンドウ
 * @throws {WebextError} `USER_GESTURE_REQUIRED` / `UNSUPPORTED_OPERATION` / `WINDOW_NOT_FOUND` など
 *
 * @example
 * ```ts
 * import { openSidePanel } from '@midra/webext-utils/side-panel'
 *
 * button.addEventListener('click', () => {
 *   openSidePanel().catch(console.error)
 * })
 * ```
 */
export function openSidePanel(options?: SidePanelWindowOptions): Promise<void> {
  return performStateChange('open', options)
}

/**
 * サイドパネルを閉じます。
 *
 * {@link openSidePanel} と同じく、ユーザー操作の処理内で呼び出してください。
 * 既に閉じている場合は何もしません。完了した時点で、{@link isSidePanelOpen} は `false` を返します。
 *
 * @param options 対象ウィンドウ。省略時はユーザーが操作中のウィンドウ
 */
export function closeSidePanel(
  options?: SidePanelWindowOptions,
): Promise<void> {
  return performStateChange('close', options)
}

/**
 * サイドパネルが開いていれば閉じ、閉じていれば開きます。
 *
 * {@link openSidePanel} と同じく、ユーザー操作の処理内で呼び出してください。
 *
 * @param options 対象ウィンドウ。省略時はユーザーが操作中のウィンドウ
 */
export function toggleSidePanel(
  options?: SidePanelWindowOptions,
): Promise<void> {
  return performStateChange('toggle', options)
}

/**
 * このウィンドウでサイドパネル（この拡張機能のパネル）が開いているかを返します。
 *
 * ユーザー操作は不要です。正しく判定するには、パネル側のページで {@link registerSidePanelPage} を
 * 呼び出してください（Chrome はブラウザ API からパネルのウィンドウを取得できないため、
 * パネル自身と Background の {@link startSidePanelBackground} が状態を返します）。
 *
 * @param options 対象ウィンドウ。省略時は最後にフォーカスされたウィンドウ
 *
 * @example
 * ```ts
 * import { isSidePanelOpen } from '@midra/webext-utils/side-panel'
 *
 * if (await isSidePanelOpen()) console.log('opened')
 * ```
 */
export async function isSidePanelOpen(
  options?: SidePanelWindowOptions,
): Promise<boolean> {
  try {
    detectNativeApi('isOpen')
    const windowId =
      parseWindowOptions(options, 'isOpen') ??
      (await getFocusedWindowId('isOpen'))
    return await queryOpenState(windowId)
  } catch (cause) {
    throw convertSidePanelError('isOpen', cause)
  }
}
