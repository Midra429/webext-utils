/**
 * Background・Content Script・拡張機能のページの間で、型付きのメッセージを送受信するモジュールです。
 *
 * @module
 */
import type { WebextError } from '../internal/errors'
import type { Subscription, Unsubscribe } from '../internal/types'
import type { RuntimePolicy } from './page/bridge'
import type {
  MessageTarget,
  MessagingClient,
  MessagingOptions,
  PageBridgeOptions,
  ScopedMessagingClient,
  TargetSendOptions,
} from './types'

import { asRecord } from '../internal/browser'
import { currentHub } from './hub'
import { IsolatedBridge } from './page/bridge'
import { PageClient } from './page/client'
import {
  assertTimeoutMs,
  createMessagingError,
  DEFAULT_TIMEOUT_MS,
  parseMessageTarget,
  withDeadline,
} from './protocol'

export type { ErrorCode, WebextErrorOptions } from '../internal/errors'
export type { JsonValue } from '../internal/json'
export type { Subscription, Unsubscribe } from '../internal/types'
export type {
  BackgroundTarget,
  ContentScriptTarget,
  ContentScriptTargetOptions,
  Delivery,
  MessageData,
  MessageHandler,
  MessageMap,
  MessageName,
  MessageResponse,
  MessageSender,
  MessageTarget,
  MessagingClient,
  MessagingOptions,
  NotificationName,
  NotificationReport,
  PageBridge,
  PageBridgeOptions,
  PageMessageRule,
  ResolvedMessages,
  ScopedMessagingClient,
  TargetSendOptions,
  ViewTarget,
  ViewTargetContext,
  ViewTargetOptions,
} from './types'

export { WebextError, isWebextError } from '../internal/errors'
export { targets } from './targets'

function parseTargetSendOptions(value: unknown): { timeoutMs?: number } {
  if (value === undefined) return {}
  const record = asRecord(value)
  if (!record || Object.keys(record).some((key) => key !== 'timeoutMs')) {
    throw createMessagingError(
      'INVALID_ARGUMENT',
      '送信オプションは { timeoutMs?: number } の形で指定してください',
    )
  }
  if (record.timeoutMs !== undefined) assertTimeoutMs(record.timeoutMs)
  return record.timeoutMs === undefined ? {} : { timeoutMs: record.timeoutMs }
}

/**
 * 型付きのメッセージ送受信クライアントを作成します。
 *
 * 作成するだけではブラウザ API に触れません。Background では
 * {@link startMessagingBackground} の登録が必要です。
 *
 * @typeParam Override メッセージの型定義（関数シグネチャ形式）。グローバルの `WebextMessages` と統合されます
 * @param options MAIN world で使う場合のブリッジ設定
 *
 * @example
 * ```ts
 * import { createMessaging, targets } from '@midra/webext-utils/messaging'
 *
 * type Messages = {
 *   'app:version': () => string
 *   'page:title': () => string
 * }
 *
 * const messaging = createMessaging<Messages>()
 * const version = await messaging.send('app:version')
 * const title = await messaging.to(targets.contentScript(tabId)).send('page:title')
 * ```
 */
export function createMessaging<Override = Record<never, never>>(
  options: MessagingOptions = {},
): MessagingClient<Override> {
  if (options.bridge) return PageClient.create<Override>(options.bridge.channel)

  const owner = {}
  const cancellations = new Set<(error: WebextError) => void>()
  let disposed = false
  const bridges = new Set<IsolatedBridge>()

  function assertActive(): void {
    if (disposed) {
      throw createMessagingError(
        'TRANSPORT_CLOSED',
        'messaging クライアントは破棄されています',
      )
    }
  }

  function createScoped(
    target: MessageTarget,
    sendOptions: { timeoutMs?: number },
  ): ScopedMessagingClient<Override> {
    const base = {
      target,
      cancellations,
      ...(sendOptions.timeoutMs !== undefined
        ? { timeoutMs: sendOptions.timeoutMs }
        : {}),
    }
    const scoped = {
      async send(name: string, data?: unknown) {
        assertActive()
        return await currentHub().send({
          ...base,
          name,
          data,
          mode: 'send',
        })
      },
      async trySend(name: string, data?: unknown) {
        assertActive()
        return await currentHub().send({
          ...base,
          name,
          data,
          mode: 'send',
          ignoreMissing: true,
        })
      },
      async notify(name: string, data?: unknown) {
        assertActive()
        return await currentHub().send({
          ...base,
          name,
          data,
          mode: 'notify',
        })
      },
      async tryNotify(name: string, data?: unknown) {
        assertActive()
        return await currentHub().send({
          ...base,
          name,
          data,
          mode: 'notify',
          ignoreMissing: true,
        })
      },
      async notifyAll(name: string, data?: unknown) {
        assertActive()
        return await currentHub().send({
          ...base,
          name,
          data,
          mode: 'all',
        })
      },
    }
    return scoped as unknown as ScopedMessagingClient<Override>
  }

  // The public generic contract is erased only at this runtime boundary. All
  // wire values remain unknown and are validated before crossing native APIs.
  const client = {
    async send(name: string, data?: unknown) {
      assertActive()
      return await currentHub().send({
        name,
        data,
        mode: 'send',
        cancellations,
      })
    },
    async trySend(name: string, data?: unknown) {
      assertActive()
      return await currentHub().send({
        name,
        data,
        mode: 'send',
        ignoreMissing: true,
        cancellations,
      })
    },
    async notify(name: string, data?: unknown) {
      assertActive()
      return await currentHub().send({
        name,
        data,
        mode: 'notify',
        cancellations,
      })
    },
    async tryNotify(name: string, data?: unknown) {
      assertActive()
      return await currentHub().send({
        name,
        data,
        mode: 'notify',
        ignoreMissing: true,
        cancellations,
      })
    },
    to(target: MessageTarget, sendOptions?: TargetSendOptions) {
      assertActive()
      const validatedTarget = parseMessageTarget(target)
      const validatedOptions = parseTargetSendOptions(sendOptions)
      return createScoped(validatedTarget, validatedOptions)
    },
    on(
      name: string,
      handler: (data: unknown, sender: unknown) => unknown,
    ): Subscription {
      assertActive()
      return currentHub().on(owner, name, handler)
    },
    installPageBridge(bridgeOptions: PageBridgeOptions<Override>) {
      assertActive()
      const bridge = new IsolatedBridge(
        currentHub(),
        bridgeOptions as unknown as RuntimePolicy,
        undefined,
        () => bridges.delete(bridge),
      )
      bridges.add(bridge)
      return bridge
    },
    async ready(): Promise<void> {
      assertActive()
      await withDeadline(
        currentHub().ready(),
        Date.now() + DEFAULT_TIMEOUT_MS,
        cancellations,
      )
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const bridge of bridges) bridge.dispose()
      bridges.clear()
      for (const cancel of cancellations) {
        cancel(
          createMessagingError(
            'TRANSPORT_CLOSED',
            'messaging クライアントが破棄されました',
          ),
        )
      }
      cancellations.clear()
      currentHub().dispose(owner)
    },
  }
  return client as unknown as MessagingClient<Override>
}

/**
 * Background でメッセージの中継（ルーター）を開始します。
 *
 * Background のスクリプトの最上位で、最初の `await` より前に呼び出してください
 * （Service Worker / イベントページの再起動ごとに必要です）。
 *
 * @returns ルーターを停止する関数
 * @throws {WebextError} Background 以外では `CONTEXT_UNAVAILABLE`、二重登録は `INVALID_ARGUMENT`
 *
 * @example
 * ```ts
 * // background.ts
 * import { createMessaging, startMessagingBackground } from '@midra/webext-utils/messaging'
 *
 * startMessagingBackground()
 * const messaging = createMessaging<Messages>()
 * messaging.on('app:version', () => '1.0.0')
 * ```
 */
export function startMessagingBackground(): Unsubscribe {
  return currentHub().startBackground()
}
