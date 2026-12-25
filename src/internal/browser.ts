// Only look up APIs when an operation runs. Preserve the native receiver and
// select each method independently so partial polyfills can coexist with chrome.

/** オブジェクトまたは関数であれば Record として返します。 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null &&
    (typeof value === 'object' || typeof value === 'function')
    ? (value as Record<string, unknown>)
    : undefined
}

/** 任意の値から安全にプロパティを読み取ります。 */
export function getProperty(value: unknown, key: string): unknown {
  return asRecord(value)?.[key]
}

/** `browser` → `chrome` の順でネイティブ API の値を取得します。 */
export function getNativeValue(...path: string[]): unknown {
  for (const namespace of ['browser', 'chrome']) {
    let current: unknown = getProperty(globalThis, namespace)
    for (const segment of path) {
      current = getProperty(current, segment)
    }
    if (current !== undefined) return current
  }
  return undefined
}

/** `browser` → `chrome` の順でネイティブ API のメソッドをバインド済み関数として取得します。 */
export function getNativeMethod(
  ...path: string[]
): ((...args: unknown[]) => unknown) | undefined {
  for (const namespace of ['browser', 'chrome']) {
    let receiver: unknown = getProperty(globalThis, namespace)
    for (const segment of path.slice(0, -1)) {
      receiver = getProperty(receiver, segment)
    }
    const method = getProperty(receiver, path[path.length - 1] ?? '')
    if (typeof method === 'function') {
      const boundMethod = method as (...methodArgs: unknown[]) => unknown
      return (...args) => boundMethod.apply(receiver, args)
    }
  }
  return undefined
}

/** 0 以上の安全な整数 ID であるかを判定します。 */
export function isValidId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** `runtime.Port` の最小インターフェースです。 */
export interface NativePort {
  name: string
  sender?: unknown
  postMessage(message: unknown): void
  disconnect(): void
  onMessage: {
    addListener(callback: (value: unknown) => void): void
    removeListener(callback: (value: unknown) => void): void
  }
  onDisconnect: {
    addListener(callback: () => void): void
    removeListener(callback: () => void): void
  }
}

/** 値が `NativePort` として使えるかを判定します。 */
export function isNativePort(value: unknown): value is NativePort {
  const candidate = asRecord(value)
  return (
    typeof candidate?.name === 'string' &&
    typeof candidate.postMessage === 'function' &&
    typeof candidate.disconnect === 'function' &&
    typeof asRecord(candidate.onMessage)?.addListener === 'function' &&
    typeof asRecord(candidate.onDisconnect)?.addListener === 'function'
  )
}

/** `NativePort` の受信・切断リスナーを登録し、解除関数を返します。 */
export function observeNativePort(
  port: NativePort,
  onMessage: (value: unknown) => void,
  onDisconnect: () => void,
): () => void {
  port.onMessage.addListener(onMessage)
  port.onDisconnect.addListener(onDisconnect)
  return () => {
    port.onMessage.removeListener(onMessage)
    port.onDisconnect.removeListener(onDisconnect)
  }
}
