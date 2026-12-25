import { getNativeMethod } from './browser'
import { WebextError } from './errors'

/** 文字列を `URL` にパースします。失敗時は `undefined` を返します。 */
export function parseUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

// Extension schemes have opaque URL.origin ("null") in some runtimes.
// Compare the parsed scheme and authority, never opaque origins or URL prefixes.
export function isExtensionUrl(url: URL, root: URL): boolean {
  return (
    (root.protocol === 'chrome-extension:' ||
      root.protocol === 'moz-extension:') &&
    url.protocol === root.protocol &&
    url.host === root.host &&
    !url.username &&
    !url.password
  )
}

/** 現在の拡張機能のルート URL を取得します。取得できなければ `CONTEXT_UNAVAILABLE` を投げます。 */
export function getExtensionRootUrl(operation: string): URL {
  const root = parseUrl(getNativeMethod('runtime', 'getURL')?.(''))
  if (!root || !isExtensionUrl(root, root)) {
    throw new WebextError(
      'CONTEXT_UNAVAILABLE',
      operation,
      '拡張機能のランタイムを使えません',
    )
  }
  return root
}

/** 相対パスまたは拡張機能 URL をこの拡張機能の絶対 URL に解決します。 */
export function resolveExtensionPageUrl(
  value: unknown,
  operation: string,
  options: {
    fromNative?: boolean
    message?: string
  } = {},
): URL {
  const root = getExtensionRootUrl(operation)
  let resolved: URL | undefined
  if (typeof value === 'string' && value.trim()) {
    try {
      resolved = new URL(value, root)
    } catch {
      /* Rejected below. */
    }
  }
  if (!resolved || !isExtensionUrl(resolved, root)) {
    throw new WebextError(
      options.fromNative ? 'UNSUPPORTED_OPERATION' : 'INVALID_ARGUMENT',
      operation,
      options.message ?? '指定されたページはこの拡張機能のものではありません',
    )
  }
  return resolved
}
