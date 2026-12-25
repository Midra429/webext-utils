import type { Unsubscribe } from '../internal/types'
import type { MessageHub } from '../messaging/hub'
import type { MessageSender, MessageTarget } from '../messaging/types'
import type {
  StorageArea,
  StorageBackgroundOptions,
  StorageSubscription,
  StorageWatchOptions,
} from './types'

import { asRecord } from '../internal/browser'
import { toWebextError } from '../internal/errors'
import { assertJsonValue, cloneJsonValue, deepEqual } from '../internal/json'
import { createSubscription } from '../internal/subscription'
import { BrowserEnvironment } from '../messaging/environment'
import { currentHub } from '../messaging/hub'
import { StorageEngine } from './engine'
import {
  assertStorageKey,
  assertStorageSegments,
  createStorageError,
  isWithinNamespace,
  parseStorageKeys,
} from './keys'

const UUID_PATTERN = /^[0-9a-f-]{36}$/
const STORAGE_RPC_NAME = '__webext_utils__storage_rpc_v1'
const SUBSCRIPTIONS_KEY = '__webext_utils__storage_subscriptions_v1'

export interface RawStorageChange {
  key: string
  oldValue?: unknown
  newValue?: unknown
}

export type StorageOperation = 'get' | 'set' | 'remove'

interface SavedSubscription {
  area: StorageArea
  prefix: string
  keys?: string[]
  receiver: string
  target: MessageTarget
}

export function assertStorageArea(
  value: unknown,
): asserts value is StorageArea {
  if (value !== 'local' && value !== 'sync' && value !== 'session') {
    throw createStorageError('INVALID_ARGUMENT', 'ストレージ領域が不正です')
  }
}

export function parseStorageRequest(value: unknown): {
  area: StorageArea
  operation: StorageOperation
  keys: string[]
  values: Record<string, unknown>
} {
  const record = asRecord(value)
  if (
    !record ||
    Object.keys(record).some(
      (key) => !['area', 'operation', 'keys', 'values'].includes(key),
    )
  ) {
    throw createStorageError('INVALID_ARGUMENT', 'ストレージの要求が不正です')
  }
  assertStorageArea(record.area)
  if (
    record.operation !== 'get' &&
    record.operation !== 'set' &&
    record.operation !== 'remove'
  ) {
    throw createStorageError(
      'ACCESS_DENIED',
      'このストレージ操作は許可されていません',
    )
  }

  const names = parseStorageKeys(record.keys)
  const values = record.values === undefined ? {} : asRecord(record.values)
  if (
    !values ||
    (record.operation !== 'set' && Object.keys(values).length > 0)
  ) {
    throw createStorageError('INVALID_ARGUMENT', 'ストレージの値が不正です')
  }
  if (
    record.operation === 'set' &&
    (Object.keys(values).length !== names.length ||
      names.some((name) => !Object.hasOwn(values, name)))
  ) {
    throw createStorageError(
      'INVALID_ARGUMENT',
      'ストレージのキーと値が対応していません',
    )
  }

  assertJsonValue(values, 'storage')
  return {
    area: record.area,
    operation: record.operation,
    keys: names,
    values: cloneJsonValue(values),
  }
}

export class StorageRuntime {
  readonly engine: StorageEngine
  private nativeObservers = new Set<
    (changes: RawStorageChange[], area: StorageArea) => void
  >()
  private removeNativeListener: Unsubscribe | undefined
  private started = false
  private backgroundEpoch = 0

  constructor(
    readonly env = new BrowserEnvironment(),
    private getHub: () => MessageHub = currentHub,
    locks?: () => LockManager | undefined,
  ) {
    this.engine = new StorageEngine(env, locks)
  }

  mode(): 'direct' | 'rpc' {
    const context = this.env.context.get()
    if (context.kind === 'unknown') {
      throw createStorageError(
        'CONTEXT_UNAVAILABLE',
        'storage の実行場所を特定できません',
      )
    }
    if (context.kind === 'content-script') {
      if (context.world === 'MAIN') {
        throw createStorageError(
          'ACCESS_DENIED',
          'MAIN world の storage にはブリッジが必要です',
        )
      }
      return 'rpc'
    }
    return 'direct'
  }

  private async sendRpc(payload: unknown): Promise<unknown> {
    return await this.getHub().send({
      name: STORAGE_RPC_NAME,
      data: payload,
      target: { context: 'background' },
      mode: 'send',
      internal: true,
    })
  }

  async execute(
    area: StorageArea,
    operation: StorageOperation,
    names: string[],
    values: Record<string, unknown> = {},
  ): Promise<Record<string, unknown> | undefined> {
    const request = parseStorageRequest({
      area,
      operation,
      keys: names,
      values,
    })
    if (this.mode() === 'rpc') {
      return (await this.sendRpc(request)) as
        Record<string, unknown> | undefined
    }
    return await this.executeDirect(request)
  }

  private async executeDirect(
    request: ReturnType<typeof parseStorageRequest>,
    allowReentry = false,
  ): Promise<Record<string, unknown> | undefined> {
    return await this.engine.locked(
      request.area,
      async () => {
        const { area, operation, keys, values } = request
        if (operation === 'get') {
          const saved = await this.engine.read(area, keys)
          return Object.fromEntries(
            keys
              .filter((name) => saved[name] !== undefined)
              .map((name) => [name, cloneJsonValue(saved[name])]),
          )
        }
        if (keys.length > 0) {
          await this.engine.call(
            area,
            operation === 'set' ? 'set' : 'remove',
            operation === 'set' ? values : keys,
          )
        }
      },
      allowReentry,
    )
  }

  observe(
    callback: (changes: RawStorageChange[], area: StorageArea) => void,
  ): Unsubscribe {
    this.nativeObservers.add(callback)
    try {
      this.removeNativeListener ??= this.env.listen(
        ['storage', 'onChanged'],
        (rawChanges, area) => {
          if (area !== 'local' && area !== 'sync' && area !== 'session') return
          const changes: RawStorageChange[] = []
          for (const [name, entry] of Object.entries(
            asRecord(rawChanges) ?? {},
          )) {
            try {
              assertStorageKey(name)
              const record = asRecord(entry)
              if (!record || deepEqual(record.oldValue, record.newValue)) {
                continue
              }
              assertJsonValue(record.oldValue, 'storage.watch', true)
              assertJsonValue(record.newValue, 'storage.watch', true)
              changes.push({
                key: name,
                ...(record.oldValue === undefined
                  ? {}
                  : { oldValue: cloneJsonValue(record.oldValue) }),
                ...(record.newValue === undefined
                  ? {}
                  : { newValue: cloneJsonValue(record.newValue) }),
              })
            } catch {
              /* Metadata and non-JSON native values are not public events. */
            }
          }
          if (changes.length === 0) return
          for (const observer of this.nativeObservers) {
            try {
              observer(changes, area)
            } catch {
              /* Observers are independent. */
            }
          }
        },
      )
    } catch (error) {
      this.nativeObservers.delete(callback)
      throw error
    }

    return () => {
      this.nativeObservers.delete(callback)
      if (this.nativeObservers.size === 0) {
        this.removeNativeListener?.()
        this.removeNativeListener = undefined
      }
    }
  }

  watch(
    area: StorageArea,
    prefix: string,
    selectedKeys: string[] | undefined,
    callback: (changes: RawStorageChange[]) => void,
    options?: StorageWatchOptions,
  ): StorageSubscription {
    const matches = (change: RawStorageChange) =>
      isWithinNamespace(change.key, prefix) &&
      (!selectedKeys || selectedKeys.includes(change.key))

    const subscriptionOptions = {
      operation: 'storage.watch',
      cancelMessage: '準備が完了する前にストレージの購読が解除されました',
      ...(options?.onError ? { onError: options.onError } : {}),
    }

    if (this.mode() === 'direct') {
      return createSubscription(
        this.observe((changes, changedArea) => {
          if (changedArea === area) callback(changes.filter(matches))
        }),
        Promise.resolve(),
        subscriptionOptions,
      )
    }

    const id = crypto.randomUUID()
    const receiver = `__webext_utils__storage_watch_${id}`
    const owner = {}
    let active = true

    const stopReceiver = this.getHub().on(
      owner,
      receiver,
      (value, sender) => {
        if (
          sender.context !== 'background' ||
          sender.trust !== 'extension' ||
          !Array.isArray(value)
        ) {
          throw createStorageError(
            'ACCESS_DENIED',
            'ストレージイベントの送信元が不正です',
          )
        }
        const validated: RawStorageChange[] = []
        for (const item of value) {
          const record = asRecord(item)
          if (!record) {
            throw createStorageError(
              'VALIDATION_ERROR',
              'ストレージイベントが不正です',
            )
          }
          assertStorageKey(record.key)
          if (!matches(record as unknown as RawStorageChange)) {
            throw createStorageError(
              'ACCESS_DENIED',
              '購読範囲外のストレージイベントです',
            )
          }
          validated.push(record as unknown as RawStorageChange)
        }
        if (active) callback(validated)
      },
      true,
    )

    let registered = false
    const stopErrors = this.getHub().observeRegistrationErrors((cause) => {
      if (!registered || !active) return
      handle()
      try {
        options?.onError?.(toWebextError('storage.watch', cause))
      } catch {
        /* Independent error observer. */
      }
    })

    const registration = (async () => {
      const instanceId = await this.getHub().internalInstance()
      if (!active) return
      await this.sendRpc({
        operation: 'subscribe',
        area,
        prefix,
        ...(selectedKeys ? { keys: selectedKeys } : {}),
        id,
        receiver,
        instanceId,
      })
      registered = true
    })()

    const handle = createSubscription(
      () => {
        if (!active) return
        active = false
        stopErrors()
        stopReceiver()
        void (async () => {
          try {
            await registration
          } catch {
            /* Still remove any accepted request. */
          }
          try {
            await this.sendRpc({ operation: 'unsubscribe', id })
          } catch {
            /* Context teardown. */
          }
        })()
      },
      registration,
      subscriptionOptions,
    )
    return handle
  }

  private async accessSubscriptions(
    update?: (saved: Record<string, SavedSubscription>) => void,
  ): Promise<Record<string, SavedSubscription>> {
    const locks = this.engine.locks()
    // This metadata has its own lock; never recursively acquire the data lock.
    if (!locks) {
      throw createStorageError(
        'UNSUPPORTED_OPERATION',
        'ストレージの購読には Web Locks が必要です',
      )
    }
    return await locks.request(SUBSCRIPTIONS_KEY, async () => {
      const saved =
        (asRecord(
          (await this.engine.read('session', [SUBSCRIPTIONS_KEY]))[
            SUBSCRIPTIONS_KEY
          ],
        ) as Record<string, SavedSubscription> | undefined) ?? {}
      if (update) {
        update(saved)
        await this.engine.call('session', 'set', { [SUBSCRIPTIONS_KEY]: saved })
      }
      return saved
    })
  }

  private async pruneSubscriptions(
    tabId?: number,
    tabRemoved = false,
  ): Promise<void> {
    const epoch = this.backgroundEpoch
    const snapshot = await this.accessSubscriptions()
    if (!this.started || epoch !== this.backgroundEpoch) return

    const expired: [string, SavedSubscription][] = []
    await Promise.all(
      Object.entries(snapshot).map(async ([id, sub]) => {
        if (tabId !== undefined && sub.target.tabId !== tabId) return
        if (tabRemoved) {
          expired.push([id, sub])
          return
        }
        try {
          // An empty notification tests this exact receiver without exposing data
          // or invoking a user's observer. Router reconnect verifies saved docs.
          await this.getHub().send({
            name: sub.receiver,
            data: [],
            target: sub.target,
            timeoutMs: 2_000,
            mode: 'notify',
            internal: true,
          })
        } catch (error) {
          if (asRecord(error)?.code === 'NO_RECEIVER') expired.push([id, sub])
        }
      }),
    )

    if (expired.length === 0) return
    await this.accessSubscriptions((saved) => {
      if (!this.started || epoch !== this.backgroundEpoch) return
      for (const [id, oldSub] of expired) {
        const current = saved[id]
        if (
          current?.receiver === oldSub.receiver &&
          deepEqual(current.target, oldSub.target)
        ) {
          delete saved[id]
        }
      }
    })
  }

  startBackground(options: StorageBackgroundOptions = {}): Unsubscribe {
    if (this.env.context.get().kind !== 'background') {
      throw createStorageError(
        'CONTEXT_UNAVAILABLE',
        'storage の Background 登録は Background で行ってください',
      )
    }
    if (this.started) {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'storage の Background はすでに登録されています',
      )
    }

    const access = {
      local: true,
      sync: true,
      session: false,
      ...options.contentScriptAccess,
    }
    if (
      Object.entries(access).some(
        ([areaKey, allowed]) =>
          !['local', 'sync', 'session'].includes(areaKey) ||
          typeof allowed !== 'boolean',
      )
    ) {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'contentScriptAccess が不正です',
      )
    }

    const assertContentScriptSender = (sender: MessageSender) => {
      if (sender.trust !== 'extension' || sender.context !== 'content-script') {
        throw createStorageError(
          'ACCESS_DENIED',
          'storage の RPC はこの拡張機能の Content Script からのみ使えます',
        )
      }
    }

    const buildReceiverTarget = (
      sender: MessageSender,
      instanceId: string,
    ): MessageTarget => {
      if (sender.tabId === undefined) {
        throw createStorageError(
          'ACCESS_DENIED',
          'storage の RPC はこの拡張機能の Content Script からのみ使えます',
        )
      }
      return {
        context: 'content-script',
        world: 'ISOLATED',
        tabId: sender.tabId,
        frameId: sender.frameId ?? 0,
        ...(sender.documentId ? { documentId: sender.documentId } : {}),
        instanceId,
      }
    }

    // Ensure the messaging router is active so callers don't hit ordering traps.
    const releaseRouter = this.getHub().ensureBackgroundRouter()
    const owner = {}
    let stopRpc: Unsubscribe | undefined
    let stopWatch: Unsubscribe | undefined
    const cleanups: Unsubscribe[] = []

    try {
      stopRpc = this.getHub().on(
        owner,
        STORAGE_RPC_NAME,
        async (value, sender) => {
          assertContentScriptSender(sender)
          const record = asRecord(value)
          if (record?.operation === 'unsubscribe') {
            if (typeof record.id !== 'string') {
              throw createStorageError('INVALID_ARGUMENT', '購読 ID が不正です')
            }
            await this.accessSubscriptions((saved) => {
              const entry = saved[record.id as string]
              if (
                entry &&
                entry.target.context === 'content-script' &&
                entry.target.tabId === sender.tabId &&
                entry.target.documentId === sender.documentId &&
                entry.target.frameId === (sender.frameId ?? 0)
              ) {
                delete saved[record.id as string]
              }
            })
            return
          }

          assertStorageArea(record?.area)
          if (!access[record.area]) {
            throw createStorageError(
              'ACCESS_DENIED',
              'このストレージ領域への Content Script からのアクセスは無効です',
            )
          }

          if (record.operation === 'subscribe') {
            if (
              Object.keys(record).some(
                (field) =>
                  ![
                    'operation',
                    'area',
                    'prefix',
                    'keys',
                    'id',
                    'receiver',
                    'instanceId',
                  ].includes(field),
              ) ||
              typeof record.id !== 'string' ||
              !UUID_PATTERN.test(record.id) ||
              record.receiver !==
                `__webext_utils__storage_watch_${record.id}` ||
              typeof record.instanceId !== 'string' ||
              typeof record.prefix !== 'string'
            ) {
              throw createStorageError(
                'INVALID_ARGUMENT',
                'ストレージの購読内容が不正です',
              )
            }

            if (record.prefix) assertStorageSegments(record.prefix)
            const selected =
              record.keys === undefined
                ? undefined
                : parseStorageKeys(record.keys)
            if (
              selected?.some(
                (name) => !isWithinNamespace(name, record.prefix as string),
              )
            ) {
              throw createStorageError(
                'INVALID_ARGUMENT',
                '購読するキーが namespace の外にあります',
              )
            }

            if (Object.keys(await this.accessSubscriptions()).length >= 1024) {
              await this.pruneSubscriptions()
            }
            await this.accessSubscriptions((saved) => {
              if (
                Object.keys(saved).length >= 1024 &&
                !Object.hasOwn(saved, record.id as string)
              ) {
                throw createStorageError(
                  'QUOTA_EXCEEDED',
                  'ストレージの購読が多すぎます',
                )
              }
              saved[record.id as string] = {
                area: record.area as StorageArea,
                prefix: record.prefix as string,
                ...(selected ? { keys: selected } : {}),
                receiver: record.receiver as string,
                target: buildReceiverTarget(
                  sender,
                  record.instanceId as string,
                ),
              }
            })
            return
          }

          return await this.executeDirect(parseStorageRequest(record), true)
        },
        true,
      )

      stopWatch = this.observe((changes, changedArea) => {
        void (async () => {
          // Receivers are independent: an unresponsive tab must not delay others.
          const entries = Object.entries(await this.accessSubscriptions())
          await Promise.all(
            entries.map(async ([id, sub]) => {
              if (sub.area !== changedArea || !access[changedArea]) return
              const matched = changes.filter(
                (change) =>
                  isWithinNamespace(change.key, sub.prefix) &&
                  (!sub.keys || sub.keys.includes(change.key)),
              )
              if (matched.length === 0) return
              try {
                await this.getHub().send({
                  name: sub.receiver,
                  data: matched,
                  target: sub.target,
                  mode: 'notify',
                  internal: true,
                })
              } catch (error) {
                if (asRecord(error)?.code === 'NO_RECEIVER') {
                  await this.accessSubscriptions((saved) => {
                    delete saved[id]
                  })
                }
              }
            }),
          )
        })().catch(() => {})
      })

      const schedulePrune = (tabId: unknown, removed: boolean) => {
        if (typeof tabId !== 'number') return
        void this.pruneSubscriptions(tabId, removed).catch(() => {
          /* Preserve records on native failure; retry at navigation/capacity. */
        })
      }

      cleanups.push(
        this.getHub().observeDisconnects((sender) => {
          if (sender.context === 'content-script') {
            schedulePrune(sender.tabId, false)
          }
        }),
      )
      cleanups.push(
        this.env.listen(['tabs', 'onRemoved'], (tabId) =>
          schedulePrune(tabId, true),
        ),
      )
      cleanups.push(
        this.env.listen(['tabs', 'onUpdated'], (tabId, change) => {
          if (asRecord(change)?.status === 'complete') {
            schedulePrune(tabId, false)
          }
        }),
      )
    } catch (error) {
      for (const stop of cleanups) stop()
      stopWatch?.()
      stopRpc?.()
      releaseRouter()
      throw error
    }

    this.started = true
    let active = true
    return () => {
      if (!active) return
      active = false
      this.started = false
      this.backgroundEpoch++
      stopRpc?.()
      stopWatch?.()
      for (const stop of cleanups) stop()
      releaseRouter()
    }
  }
}
