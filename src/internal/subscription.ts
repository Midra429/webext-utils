import type { Subscription, Unsubscribe } from './types'

import { toWebextError, WebextError } from './errors'

export interface CreateSubscriptionOptions {
  operation: string
  cancelMessage: string
  onError?(error: WebextError): void
}

/**
 * 解除関数と完了待機用の `ready` Promise をまとめた {@link Subscription} を生成します。
 *
 * `ready` が await されない場合でも未処理の Promise 拒否にならないよう内部で監視し、
 * 失敗時は自動的に解除して `onError` を呼び出します。
 */
export function createSubscription(
  cleanup: Unsubscribe,
  registration: Promise<void>,
  options: CreateSubscriptionOptions,
): Subscription {
  let active = true
  let settled = false
  let rejectCancelled!: (error: WebextError) => void

  const cancelled = new Promise<never>((_, reject) => {
    rejectCancelled = reject
  })

  const unsubscribe: Unsubscribe = () => {
    if (!active) return
    active = false
    if (!settled) {
      rejectCancelled(
        new WebextError(
          'TRANSPORT_CLOSED',
          options.operation,
          options.cancelMessage,
        ),
      )
    }
    cleanup()
  }

  const ready = Promise.race([registration, cancelled])
  void (async () => {
    try {
      await ready
      settled = true
    } catch (cause) {
      settled = true
      const shouldReport = active
      unsubscribe()
      if (shouldReport) {
        try {
          options.onError?.(toWebextError(options.operation, cause))
        } catch {
          /* An error observer cannot retain subscription resources. */
        }
      }
    }
  })()

  return Object.assign(unsubscribe, { ready })
}
