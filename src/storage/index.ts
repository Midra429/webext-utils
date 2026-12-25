/**
 * 型付きのストレージ（`storage.local` / `sync` / `session`）を扱うモジュールです。
 *
 * @module
 */
import type { JsonValue } from '../internal/json'
import type { Unsubscribe } from '../internal/types'
import type {
  StorageBackgroundOptions,
  StorageClient,
  StorageOptions,
} from './types'

import { createStorageClient, currentStorageRuntime } from './client'

export type { ErrorCode, WebextErrorOptions } from '../internal/errors'
export type { JsonValue } from '../internal/json'
export type { Subscription, Unsubscribe } from '../internal/types'
export type {
  MigrationDraft,
  MigrationPlan,
  MigrationResult,
  MigrationStep,
  PageStoragePolicy,
  StorageArea,
  StorageBackgroundOptions,
  StorageChange,
  StorageClient,
  StorageKey,
  StorageNamespace,
  StorageOptions,
  StoragePrefix,
  StorageSchema,
  StorageSubscription,
  StorageValidators,
  StorageWatchOptions,
  UnknownStorageChange,
} from './types'

export { WebextError, isWebextError } from '../internal/errors'

/**
 * 型付きのストレージクライアントを作成します。
 *
 * 作成するだけではブラウザ API に触れません。Manifest に `"permissions": ["storage"]` が必要です。
 *
 * @typeParam S スキーマ。キーは保存キー（ドット区切り）、値は JSON 互換の型
 * @param options 保存先の領域・validator など
 *
 * @example
 * ```ts
 * import { createStorage } from '@midra/webext-utils/storage'
 *
 * const storage = createStorage<{
 *   'settings.theme': 'light' | 'dark'
 *   'settings.fontSize': number
 * }>()
 *
 * await storage.set('settings.theme', 'dark')
 * const theme = await storage.get('settings.theme', 'light') // 'light' | 'dark'
 * ```
 */
export function createStorage<S extends { [K in keyof S]: JsonValue }>(
  options?: StorageOptions<S>,
): StorageClient<S> {
  return createStorageClient(options)
}

/**
 * Background で、Content Script からのストレージ操作を受け付けます。
 *
 * Content Script（または MAIN world）からストレージを使う場合に必要です。
 * Background のスクリプトの最上位で、最初の `await` より前に呼び出してください。
 * 内部で必要なメッセージルーターが未起動の場合は自動的に確保します。
 *
 * @returns 登録を解除する関数
 *
 * @example
 * ```ts
 * import { startStorageBackground } from '@midra/webext-utils/storage'
 *
 * startStorageBackground({ contentScriptAccess: { session: true } })
 * ```
 */
export function startStorageBackground(
  options?: StorageBackgroundOptions,
): Unsubscribe {
  return currentStorageRuntime().startBackground(options)
}
