import { asRecord, getNativeMethod, isValidId } from './browser'
import {
  POPOUT_KEY_PREFIX,
  POPOUT_PARAM,
  POPOUT_TOKEN_PATTERN,
} from './constants'

export { POPOUT_KEY_PREFIX, POPOUT_PARAM, POPOUT_TOKEN_PATTERN }

// Storage format shared by the popout manager (writer) and context (reader).
export interface PopoutRecord {
  version: 1
  status: 'ready'
  token: string
  windowId: number
  tabId: number
  source: 'popup' | 'side-panel'
  page: string
  associatedTabId?: number
}

/** URL のクエリから有効な popout トークンを 1 つだけ取り出します。 */
export function parsePopoutToken(url: URL): string | undefined {
  const tokens = url.searchParams.getAll(POPOUT_PARAM)
  return tokens.length === 1 && POPOUT_TOKEN_PATTERN.test(tokens[0] ?? '')
    ? tokens[0]
    : undefined
}

/** URL から内部の popout パラメーターを取り除いたページ URL を返します。 */
export function stripPopoutParam(url: URL): string {
  const page = new URL(url.href)
  page.searchParams.delete(POPOUT_PARAM)
  return page.href
}

/** `storage.session` から popout 記録を読み取り、タブ・ウィンドウと照合します。 */
export async function readPopoutRecord(
  url: URL,
  tabId: number,
  windowId: number,
): Promise<PopoutRecord | undefined> {
  const token = parsePopoutToken(url)
  const sessionGet = getNativeMethod('storage', 'session', 'get')
  if (!token || !sessionGet) return undefined

  const storageKey = `${POPOUT_KEY_PREFIX}${token}`
  // Pending records can become ready while the newly created page starts.
  for (let attempt = 0; attempt < 4; attempt++) {
    const stored = asRecord(
      asRecord(await sessionGet(storageKey))?.[storageKey],
    )
    if (
      !stored ||
      stored.version !== 1 ||
      stored.token !== token ||
      stored.page !== stripPopoutParam(url)
    ) {
      return undefined
    }
    if (stored.status === 'pending' && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      continue
    }
    if (
      stored.status !== 'ready' ||
      stored.tabId !== tabId ||
      stored.windowId !== windowId ||
      !isValidId(stored.tabId) ||
      !isValidId(stored.windowId) ||
      (stored.source !== 'popup' && stored.source !== 'side-panel') ||
      (stored.associatedTabId !== undefined &&
        !isValidId(stored.associatedTabId))
    ) {
      return undefined
    }
    return {
      version: 1,
      status: 'ready',
      token,
      tabId,
      windowId,
      source: stored.source,
      page: stored.page,
      ...(isValidId(stored.associatedTabId)
        ? { associatedTabId: stored.associatedTabId }
        : {}),
    }
  }
  return undefined
}
