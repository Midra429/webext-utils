/**
 * 現在のコードがどこ（Background・Content Script・ポップアップなど）で実行されているかを判定するモジュールです。
 *
 * @module
 */
import type { Unsubscribe } from '../internal/types'
import type { ContextInfo, ContextMetadata, ContextRegistration } from './types'

import {
  asRecord,
  getNativeMethod,
  getNativeValue,
  getProperty,
  isValidId,
} from '../internal/browser'
import { POPOUT_PARAM, REGISTERABLE_CONTEXT_KINDS } from '../internal/constants'
import { toWebextError, WebextError } from '../internal/errors'
import { readPopoutRecord } from '../internal/popout-record'
import { isExtensionUrl, parseUrl } from '../internal/url'

export type { ErrorCode, WebextErrorOptions } from '../internal/errors'
export type { Subscription, Unsubscribe } from '../internal/types'
export type {
  ContentScriptWorld,
  ContextInfo,
  ContextKind,
  ContextMetadata,
  ContextRegistration,
  ContextSource,
  ViewKind,
} from './types'

export { WebextError, isWebextError } from '../internal/errors'

interface RuntimeEnvironment {
  href: string | undefined
  document: unknown
  window: unknown
  isExtensionOrigin: boolean
  isServiceWorker: boolean
  isIsolatedContentScript: boolean
}

const REGISTERABLE_KIND_SET: ReadonlySet<string> = new Set(
  REGISTERABLE_CONTEXT_KINDS,
)

const registrations = new Set<ContextRegistration>()
let cached: { env: RuntimeEnvironment; info: ContextInfo } | undefined
let generation = 0
let observedWindow: unknown

function invalidateCache(): void {
  cached = undefined
  generation++
}

function inspectEnvironment(): RuntimeEnvironment {
  const href = getProperty(getProperty(globalThis, 'location'), 'href')
  const document = getProperty(globalThis, 'document')
  const window = getProperty(globalThis, 'window')
  const currentUrl = parseUrl(href)
  const extensionRoot = parseUrl(getNativeMethod('runtime', 'getURL')?.(''))
  const hasRuntime =
    typeof getNativeValue('runtime', 'id') === 'string' &&
    Boolean(getNativeMethod('runtime', 'getManifest')) &&
    Boolean(extensionRoot)
  const isExtensionOrigin =
    hasRuntime &&
    currentUrl !== undefined &&
    extensionRoot !== undefined &&
    isExtensionUrl(currentUrl, extensionRoot)
  const ServiceWorkerScope = getProperty(globalThis, 'ServiceWorkerGlobalScope')
  const isServiceWorker =
    isExtensionOrigin &&
    !document &&
    typeof ServiceWorkerScope === 'function' &&
    globalThis instanceof ServiceWorkerScope

  return {
    href: typeof href === 'string' ? href : undefined,
    document,
    window,
    isExtensionOrigin,
    isServiceWorker,
    isIsolatedContentScript:
      hasRuntime && Boolean(document) && Boolean(window) && !isExtensionOrigin,
  }
}

function currentEnvironment(): RuntimeEnvironment {
  const env = inspectEnvironment()
  if (
    cached &&
    (cached.env.href !== env.href ||
      cached.env.document !== env.document ||
      cached.env.window !== env.window)
  ) {
    invalidateCache()
  }
  return env
}

function detectSyncSnapshot(env: RuntimeEnvironment): ContextInfo {
  if (env.isServiceWorker) return { kind: 'background', source: 'native' }
  if (env.isIsolatedContentScript) {
    return { kind: 'content-script', world: 'ISOLATED', source: 'native' }
  }
  if (!env.isExtensionOrigin || !env.document || !env.window) {
    return { kind: 'unknown', source: 'unknown' }
  }

  const url = parseUrl(env.href)
  if (url?.searchParams.has(POPOUT_PARAM)) {
    return { kind: 'unknown', source: 'unknown' }
  }

  if (getNativeMethod('extension', 'getBackgroundPage')?.() === env.window) {
    return { kind: 'background', source: 'native' }
  }

  if (isValidId(getNativeValue('devtools', 'inspectedWindow', 'tabId'))) {
    return { kind: 'devtools', source: 'native' }
  }

  const getViews = getNativeMethod('extension', 'getViews')
  if (getViews) {
    const popupViews = getViews({ type: 'popup' })
    if (Array.isArray(popupViews) && popupViews.includes(env.window)) {
      return { kind: 'popup', source: 'native' }
    }
    // Side panels are identified by resolveContext() only. Chrome has no
    // synchronous evidence for them, so Firefox's `sidebar` view type is not used.
    const tabViews = getViews({ type: 'tab' })
    if (Array.isArray(tabViews) && tabViews.includes(env.window)) {
      return { kind: 'extension-page', source: 'native' }
    }
  }

  return { kind: 'unknown', source: 'unknown' }
}

function extractContextMetadata(
  nativeContext: Record<string, unknown>,
): ContextMetadata {
  return {
    source: 'native',
    ...(isValidId(nativeContext.tabId) ? { tabId: nativeContext.tabId } : {}),
    ...(isValidId(nativeContext.frameId)
      ? { frameId: nativeContext.frameId }
      : {}),
    ...(isValidId(nativeContext.windowId)
      ? { windowId: nativeContext.windowId }
      : {}),
    ...(typeof nativeContext.documentId === 'string'
      ? { documentId: nativeContext.documentId }
      : {}),
    ...(typeof nativeContext.contextId === 'string'
      ? { instanceId: nativeContext.contextId }
      : {}),
  }
}

function mapNativeContextKind(
  nativeContext: Record<string, unknown>,
  env: RuntimeEnvironment,
): ContextInfo['kind'] | undefined {
  switch (nativeContext.contextType) {
    case 'BACKGROUND':
      return env.isServiceWorker || env.document ? 'background' : undefined
    case 'POPUP':
      return 'popup'
    case 'SIDE_PANEL':
      return 'side-panel'
    case 'TAB':
      return 'extension-page'
    case 'DEVELOPER_TOOLS':
      return 'devtools'
    case 'OFFSCREEN_DOCUMENT':
      return 'extension-page'
    default:
      return undefined
  }
}

function isSameRegistration(
  left: ContextRegistration,
  right: ContextRegistration,
): boolean {
  return (
    left.kind === right.kind &&
    (left.kind !== 'content-script' ||
      (right.kind === 'content-script' && left.world === right.world))
  )
}

function applyRegistration(
  info: ContextInfo,
  env: RuntimeEnvironment,
): ContextInfo {
  const registeredRole = registrations.values().next().value
  if (!registeredRole) return info

  const isCompatible =
    info.kind === 'unknown' ||
    (info.kind === 'extension-page' &&
      (registeredRole.kind === 'extension-page' ||
        registeredRole.kind === 'options')) ||
    (info.kind !== 'popout' && isSameRegistration(info, registeredRole))

  const hasPopoutParam = parseUrl(env.href)?.searchParams.has(POPOUT_PARAM)
  const environmentMatches =
    registeredRole.kind === 'content-script'
      ? Boolean(env.document) &&
        !env.isExtensionOrigin &&
        (!env.isIsolatedContentScript || registeredRole.world === 'ISOLATED')
      : env.isExtensionOrigin && (Boolean(env.document) || env.isServiceWorker)

  if (!isCompatible || hasPopoutParam || !environmentMatches) {
    throw new WebextError(
      'INVALID_ARGUMENT',
      'context.register',
      '登録内容がブラウザから判定した実行場所と矛盾します',
    )
  }

  return { ...info, ...registeredRole, source: 'registered' }
}

/**
 * 現在の実行場所を同期的に返します。
 *
 * 同期的に確認できる情報と、直前の {@link resolveContext} の結果を使います。
 * サイドパネルと popout は同期的には判定できないため、{@link resolveContext} を呼ぶまで `unknown` です。
 *
 * @example
 * ```ts
 * import { getContext } from '@midra/webext-utils/context'
 *
 * if (getContext().kind === 'background') {
 *   // Background の処理
 * }
 * ```
 */
export function getContext(): ContextInfo {
  try {
    const env = currentEnvironment()
    return Object.freeze(
      applyRegistration(cached?.info ?? detectSyncSnapshot(env), env),
    )
  } catch (cause) {
    throw toWebextError('context.get', cause)
  }
}

/**
 * ブラウザ API に問い合わせて現在の実行場所を判定します。
 *
 * タブ・ウィンドウ ID などの情報も取得します。結果は {@link getContext} からも参照できます。
 *
 * @throws {WebextError} 拡張機能の実行環境ではない場合は `CONTEXT_UNAVAILABLE`
 *
 * @example
 * ```ts
 * import { resolveContext } from '@midra/webext-utils/context'
 *
 * const context = await resolveContext()
 * console.log(context.kind, context.windowId)
 * ```
 */
export async function resolveContext(): Promise<ContextInfo> {
  try {
    const env = currentEnvironment()
    if (!env.document && !env.isServiceWorker) {
      throw new WebextError(
        'CONTEXT_UNAVAILABLE',
        'context.resolve',
        '拡張機能の実行場所を特定できません',
      )
    }

    // BFCache keeps the realm alive. Drop cached native identity on departure
    // and restoration, and prevent in-flight work from restoring an old result.
    if (env.window && observedWindow !== env.window) {
      const addEventListener = getProperty(env.window, 'addEventListener')
      if (typeof addEventListener === 'function') {
        addEventListener.call(env.window, 'pagehide', invalidateCache)
        addEventListener.call(
          env.window,
          'pageshow',
          (event: { persisted?: boolean }) => {
            if (event.persisted) invalidateCache()
          },
        )
      }
      observedWindow = env.window
    }

    const epoch = generation
    let info = detectSyncSnapshot(env)

    if (env.isExtensionOrigin) {
      const isBackground = info.kind === 'background'
      const currentTab = isBackground
        ? undefined
        : asRecord(await getNativeMethod('tabs', 'getCurrent')?.())
      const currentWindow = isBackground
        ? undefined
        : asRecord(await getNativeMethod('windows', 'getCurrent')?.())
      const tabId = isValidId(currentTab?.id) ? currentTab.id : undefined
      const windowId = isValidId(currentTab?.windowId)
        ? currentTab.windowId
        : isValidId(currentWindow?.id)
          ? currentWindow.id
          : undefined

      const nativeContexts = await getNativeMethod(
        'runtime',
        'getContexts',
      )?.({})
      if (nativeContexts !== undefined && !Array.isArray(nativeContexts)) {
        throw new WebextError(
          'NATIVE_ERROR',
          'context.resolve',
          'runtime.getContexts の結果が不正です',
        )
      }

      // A URL alone is never an identity. Restrict by self tab/window and known
      // native role, then require a single candidate.
      const isTopFrame = getProperty(env.window, 'top') === env.window
      const candidates = (Array.isArray(nativeContexts) ? nativeContexts : [])
        .map(asRecord)
        .filter((candidate): candidate is Record<string, unknown> => {
          if (!candidate) return false
          if (env.isServiceWorker) return candidate.contextType === 'BACKGROUND'
          // getCurrent identifies a tab, not an embedded frame. Without a
          // native self documentId, an iframe must not borrow its parent's ID.
          if (!isTopFrame) return false
          // Chrome reports side panels with windowId -1. They are never in a
          // tab, so only a page without its own tab can match them.
          const isSidePanelWithoutWindow =
            candidate.contextType === 'SIDE_PANEL' &&
            candidate.windowId === -1 &&
            tabId === undefined
          if (
            candidate.documentUrl !== env.href ||
            windowId === undefined ||
            (candidate.windowId !== windowId && !isSidePanelWithoutWindow)
          ) {
            return false
          }
          if (tabId !== undefined && candidate.tabId !== tabId) return false
          if (tabId !== undefined && candidate.frameId !== 0) return false
          return (
            info.kind === 'unknown' ||
            mapNativeContextKind(candidate, env) === info.kind
          )
        })

      const matchedContext = candidates.length === 1 ? candidates[0] : undefined
      if (matchedContext) {
        const matchedKind = mapNativeContextKind(matchedContext, env)
        if (
          matchedKind &&
          matchedKind !== 'popout' &&
          matchedKind !== 'content-script'
        ) {
          info = {
            kind: matchedKind,
            ...extractContextMetadata(matchedContext),
          }
        }
      } else if (
        info.kind === 'unknown' &&
        candidates.length > 1 &&
        candidates.every((candidate) => candidate.contextType === 'SIDE_PANEL')
      ) {
        // The same panel page is open in several windows. The role is certain,
        // but no single native identity belongs to this document.
        info = { kind: 'side-panel', source: 'native' }
      }

      // getCurrent describes this page, never the active/associated tab.
      info = {
        ...info,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(windowId !== undefined ? { windowId } : {}),
      }

      const url = parseUrl(env.href)
      if (url?.searchParams.has(POPOUT_PARAM)) {
        const record =
          tabId !== undefined && windowId !== undefined && isTopFrame
            ? await readPopoutRecord(url, tabId, windowId)
            : undefined
        info = record
          ? {
              ...info,
              kind: 'popout',
              source: 'verified-record',
              origin: record.source,
              windowId: record.windowId,
              instanceId: record.token,
              ...(record.associatedTabId !== undefined
                ? { associatedTabId: record.associatedTabId }
                : {}),
            }
          : { kind: 'unknown', source: 'unknown' }
      }
    }

    const latestEnv = currentEnvironment()
    if (
      epoch !== generation ||
      latestEnv.href !== env.href ||
      latestEnv.document !== env.document
    ) {
      throw new WebextError(
        'CONTEXT_UNAVAILABLE',
        'context.resolve',
        '実行場所の判定中にドキュメントが変わりました',
      )
    }

    // Validate before caching so a conflicting registration cannot poison getContext().
    const resolvedInfo = applyRegistration(info, env)
    cached = { env, info }
    return Object.freeze(resolvedInfo)
  } catch (cause) {
    throw toWebextError('context.resolve', cause)
  }
}

/**
 * 自動判定できない実行場所を宣言します。
 *
 * 次の場合にエントリーポイントの先頭で呼び出してください。
 * - オプションページ: `{ kind: 'options' }`（タブで開いたページと区別できないため）
 * - MAIN world の Content Script: `{ kind: 'content-script', world: 'MAIN' }`
 *
 * ブラウザから確認できる情報と矛盾する宣言は `INVALID_ARGUMENT` になります。
 *
 * @returns 宣言を取り消す関数
 *
 * @example
 * ```ts
 * import { registerContext } from '@midra/webext-utils/context'
 *
 * registerContext({ kind: 'options' })
 * ```
 */
export function registerContext(role: ContextRegistration): Unsubscribe {
  const candidate = asRecord(role)
  if (
    !candidate ||
    !REGISTERABLE_KIND_SET.has(String(candidate.kind)) ||
    Object.keys(candidate).some(
      (key) =>
        key !== 'kind' &&
        !(candidate.kind === 'content-script' && key === 'world'),
    ) ||
    (candidate.kind === 'content-script' &&
      candidate.world !== 'MAIN' &&
      candidate.world !== 'ISOLATED')
  ) {
    throw new WebextError(
      'INVALID_ARGUMENT',
      'context.register',
      '実行場所の登録内容が不正です',
    )
  }

  if (
    [...registrations].some((existing) => !isSameRegistration(existing, role))
  ) {
    throw new WebextError(
      'INVALID_ARGUMENT',
      'context.register',
      '別の実行場所がすでに登録されています',
    )
  }

  const frozenRole = Object.freeze({ ...role })
  registrations.add(frozenRole)
  try {
    getContext()
  } catch (cause) {
    registrations.delete(frozenRole)
    throw cause
  }

  return () => {
    registrations.delete(frozenRole)
  }
}
