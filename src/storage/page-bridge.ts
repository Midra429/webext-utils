import type { Unsubscribe } from '../internal/types'
import type { ServiceClient } from '../messaging/page/services'
import type { PageBridge } from '../messaging/types'
import type {
  RawStorageChange,
  StorageOperation,
  StorageRuntime,
} from './runtime'
import type {
  PageStoragePolicy,
  StorageArea,
  StorageSubscription,
  StorageWatchOptions,
} from './types'

import { asRecord } from '../internal/browser'
import { toWebextError, WebextError } from '../internal/errors'
import { assertJsonValue, deepEqual } from '../internal/json'
import { createSubscription } from '../internal/subscription'
import { PageClient } from '../messaging/page/client'
import {
  registerService,
  serviceClients,
  serviceHosts,
} from '../messaging/page/services'
import {
  assertStorageKey,
  assertStorageSegments,
  createStorageError,
  isWithinNamespace,
  joinStorageKey,
} from './keys'
import { parseStorageRequest } from './runtime'

interface ExposedRule {
  area: StorageArea
  runtime: StorageRuntime
  read: Set<string>
  write: Set<string>
  watch: Set<string>
  validate: Record<string, (value: unknown) => boolean>
}

interface PageWatchSubscription {
  stop: Unsubscribe
  keys: string[]
  area: StorageArea
  emit(value: unknown): void
}

const storageHubs = new WeakMap<PageBridge, StoragePageHub>()

class StoragePageHub {
  rules = new Set<ExposedRule>()
  subscriptions = new Map<string, PageWatchSubscription>()
  stopService: Unsubscribe

  constructor(bridge: PageBridge) {
    this.stopService = registerService(bridge, 'storage', this)
  }

  reset(): void {
    for (const sub of this.subscriptions.values()) sub.stop()
    this.subscriptions.clear()
  }

  requireRule(
    area: StorageArea,
    storageKey: string,
    permission: 'read' | 'write' | 'watch',
  ): ExposedRule {
    const matched = [...this.rules].find(
      (rule) => rule.area === area && rule[permission].has(storageKey),
    )
    if (!matched) {
      throw createStorageError(
        'ACCESS_DENIED',
        'このストレージキーまたは操作は公開されていません',
      )
    }
    return matched
  }

  validateValue(rule: ExposedRule, storageKey: string, value: unknown): void {
    if (value === undefined) return
    try {
      if (rule.validate[storageKey]?.(value) === true) return
    } catch {
      /* Fail closed. */
    }
    throw createStorageError(
      'VALIDATION_ERROR',
      '公開しているストレージの値が検証に通りませんでした',
    )
  }

  async request(
    value: unknown,
    emit: (payload: unknown) => void,
  ): Promise<unknown> {
    const record = asRecord(value)
    if (record?.operation === 'unwatch') {
      if (
        Object.keys(record).some(
          (field) => field !== 'operation' && field !== 'id',
        ) ||
        typeof record.id !== 'string'
      ) {
        throw createStorageError(
          'INVALID_ARGUMENT',
          'ストレージの購読解除の要求が不正です',
        )
      }
      this.subscriptions.get(record.id)?.stop()
      this.subscriptions.delete(record.id)
      return
    }

    const isWatch = record?.operation === 'watch'
    if (
      isWatch &&
      (Object.keys(record).some(
        (field) =>
          !['operation', 'area', 'keys', 'prefix', 'id'].includes(field),
      ) ||
        typeof record.id !== 'string' ||
        record.id.length === 0 ||
        record.id.length > 128)
    ) {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'ページからのストレージ購読が不正です',
      )
    }

    let expandedKeys = record?.keys
    if (isWatch && record.keys === undefined) {
      if (typeof record.prefix !== 'string') {
        throw createStorageError(
          'INVALID_ARGUMENT',
          'watch の namespace が不正です',
        )
      }
      if (record.prefix) assertStorageSegments(record.prefix)
      expandedKeys = [
        ...new Set(
          [...this.rules]
            .filter((rule) => rule.area === record.area)
            .flatMap((rule) =>
              [...rule.watch].filter((name) =>
                isWithinNamespace(name, record.prefix as string),
              ),
            ),
        ),
      ]
    }

    const parsed = parseStorageRequest(
      isWatch
        ? { area: record.area, operation: 'get', keys: expandedKeys }
        : value,
    )
    const permission = isWatch
      ? 'watch'
      : parsed.operation === 'get'
        ? 'read'
        : 'write'
    const rules = parsed.keys.map((name) =>
      this.requireRule(parsed.area, name, permission),
    )

    // Validate the whole batch before invoking a single write.
    if (parsed.operation === 'set') {
      parsed.keys.forEach((name, index) => {
        const rule = rules[index]
        if (rule) this.validateValue(rule, name, parsed.values[name])
      })
    }

    if (isWatch) {
      if (rules.length === 0) {
        throw createStorageError(
          'ACCESS_DENIED',
          'watch 用に公開しているストレージキーがありません',
        )
      }
      const watchId = record.id as string
      if (this.subscriptions.size >= 256 && !this.subscriptions.has(watchId)) {
        throw createStorageError(
          'QUOTA_EXCEEDED',
          'ページからのストレージ購読が多すぎます',
        )
      }
      this.subscriptions.get(watchId)?.stop()

      const runtime = rules[0]?.runtime
      let registered = false
      const stop = runtime?.watch(
        parsed.area,
        '',
        parsed.keys,
        (changes) => {
          for (const change of changes) {
            try {
              const rule = this.requireRule(parsed.area, change.key, 'watch')
              this.requireRule(parsed.area, change.key, 'read')
              this.validateValue(rule, change.key, change.oldValue)
              this.validateValue(rule, change.key, change.newValue)
              emit({ id: watchId, change })
            } catch {
              /* Never leak rejected values or keys. */
            }
          }
        },
        {
          onError: (error) => {
            if (registered) {
              emit({
                id: watchId,
                error: { code: error.code, message: error.message },
              })
            }
          },
        },
      )
      if (!stop) {
        throw createStorageError(
          'ACCESS_DENIED',
          'ストレージの watch を使えません',
        )
      }

      this.subscriptions.set(watchId, {
        stop,
        keys: parsed.keys,
        area: parsed.area,
        emit,
      })
      try {
        await stop.ready
      } catch (error) {
        stop()
        if (this.subscriptions.get(watchId)?.stop === stop) {
          this.subscriptions.delete(watchId)
        }
        throw error
      }
      registered = true
      return { keys: parsed.keys }
    }

    const [firstRule] = rules
    if (!firstRule) {
      return parsed.operation === 'get' ? {} : undefined
    }

    const result = await firstRule.runtime.execute(
      parsed.area,
      parsed.operation,
      parsed.keys,
      parsed.values,
    )
    if (parsed.operation === 'get') {
      parsed.keys.forEach((name, index) => {
        const rule = rules[index]
        if (rule) {
          this.validateValue(
            rule,
            name,
            result && Object.hasOwn(result, name) ? result[name] : undefined,
          )
        }
      })
    }
    return result
  }
}

export function exposeStorageToPage<S>(
  runtime: StorageRuntime,
  area: StorageArea,
  prefix: string,
  bridge: PageBridge,
  policy: PageStoragePolicy<S>,
): Unsubscribe {
  if (!serviceHosts.has(bridge)) {
    throw createStorageError(
      'ACCESS_DENIED',
      '有効な ISOLATED world のブリッジが必要です',
    )
  }
  if (runtime.mode() !== 'rpc') {
    throw createStorageError(
      'CONTEXT_UNAVAILABLE',
      'ストレージの公開は ISOLATED world で行ってください',
    )
  }

  const expand = (names: readonly string[] = []) =>
    new Set(names.map((name) => joinStorageKey(prefix, name)))

  const rule: ExposedRule = {
    runtime,
    area,
    read: expand(policy.read),
    write: expand(policy.write),
    watch: expand(policy.watch),
    validate: {},
  }

  for (const [relativeKey, validator] of Object.entries(policy.validate)) {
    const fullKey = joinStorageKey(prefix, relativeKey)
    if (typeof validator !== 'function') {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'validator には関数を指定してください',
      )
    }
    rule.validate[fullKey] = validator as (value: unknown) => boolean
  }

  for (const fullKey of new Set([...rule.read, ...rule.write, ...rule.watch])) {
    if (!Object.hasOwn(rule.validate, fullKey)) {
      throw createStorageError(
        'INVALID_ARGUMENT',
        '公開するストレージキーにはすべて validator が必要です',
      )
    }
  }
  for (const fullKey of rule.watch) {
    if (!rule.read.has(fullKey)) {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'watch を許可するキーは read も許可してください',
      )
    }
  }

  let hub = storageHubs.get(bridge)
  if (!hub) {
    hub = new StoragePageHub(bridge)
    storageHubs.set(bridge, hub)
  }

  for (const existing of hub.rules) {
    if (
      existing.area === area &&
      [...rule.read, ...rule.write, ...rule.watch].some(
        (fullKey) =>
          existing.read.has(fullKey) ||
          existing.write.has(fullKey) ||
          existing.watch.has(fullKey),
      )
    ) {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'ページへのストレージ公開が重複しています',
      )
    }
  }

  hub.rules.add(rule)
  const host = hub
  return () => {
    if (!host.rules.delete(rule)) return
    for (const [id, sub] of host.subscriptions) {
      if (sub.area === area && sub.keys.some((name) => rule.watch.has(name))) {
        sub.stop()
        host.subscriptions.delete(id)
      }
    }
    if (host.rules.size === 0) {
      host.stopService()
      storageHubs.delete(bridge)
    }
  }
}

interface PageObserver {
  area: StorageArea
  prefix: string
  keys?: string[]
  callback: (changes: RawStorageChange[]) => void
  id: string
  snapshot: Record<string, unknown>
  initialized: boolean
  registration?: Promise<void>
  onError: (cause: unknown) => void
}

export class PageStorage {
  private service: ServiceClient | undefined
  private observers = new Set<PageObserver>()
  private stopEvents: Unsubscribe | undefined
  private stopReconnect: Unsubscribe | undefined
  private pendingRequests = 0

  constructor(private channel: string) {}

  private getServiceClient(): ServiceClient {
    if (!this.service) {
      const client = serviceClients.get(PageClient.create(this.channel))
      if (!client) {
        throw createStorageError(
          'CONTEXT_UNAVAILABLE',
          'ページのストレージブリッジを初期化できません',
        )
      }
      this.service = client
      this.stopEvents = this.service.listen('storage', (raw) => {
        const record = asRecord(raw)
        const change = asRecord(record?.change)
        if (record?.error) {
          const error = asRecord(record.error)
          for (const observer of this.observers) {
            if (observer.id === record.id) {
              observer.onError(
                new WebextError(
                  error?.code as WebextError['code'],
                  'storage.watch',
                  String(error?.message),
                ),
              )
            }
          }
          return
        }
        if (!record || !change || typeof change.key !== 'string') return
        try {
          assertStorageKey(change.key)
          assertJsonValue(change, 'storage.page.watch')
        } catch {
          return
        }
        for (const observer of this.observers) {
          if (
            observer.id === record.id &&
            isWithinNamespace(change.key, observer.prefix) &&
            (!observer.keys || observer.keys.includes(change.key))
          ) {
            if (change.newValue === undefined) {
              delete observer.snapshot[change.key]
            } else {
              observer.snapshot[change.key] = change.newValue
            }
            observer.callback([change as unknown as RawStorageChange])
          }
        }
      })

      this.stopReconnect = this.service.reconnect(() => {
        for (const observer of this.observers) {
          observer.registration = this.subscribeObserver(observer)
          void observer.registration.catch(observer.onError)
        }
      })
    }
    return this.service
  }

  private releaseIfIdle(): void {
    if (this.pendingRequests > 0 || this.observers.size > 0) return
    this.stopEvents?.()
    this.stopReconnect?.()
    this.service?.dispose()
    this.service = undefined
  }

  async execute(
    area: StorageArea,
    operation: StorageOperation,
    keys: string[],
    values: Record<string, unknown> = {},
  ): Promise<Record<string, unknown> | undefined> {
    this.pendingRequests++
    try {
      return (await this.getServiceClient().request('storage', {
        area,
        operation,
        keys,
        values,
      })) as Record<string, unknown> | undefined
    } finally {
      this.pendingRequests--
      this.releaseIfIdle()
    }
  }

  private async subscribeObserver(observer: PageObserver): Promise<void> {
    // watchAll has no schema at runtime. The privileged host expands a namespace.
    const response = asRecord(
      await this.getServiceClient().request('storage', {
        operation: 'watch',
        area: observer.area,
        ...(observer.keys
          ? { keys: observer.keys }
          : { prefix: observer.prefix }),
        id: observer.id,
      }),
    )
    const selectedKeys = response?.keys
    if (
      !Array.isArray(selectedKeys) ||
      !selectedKeys.every(
        (name): name is string =>
          typeof name === 'string' && isWithinNamespace(name, observer.prefix),
      )
    ) {
      throw createStorageError(
        'VALIDATION_ERROR',
        'ページの watch の応答が不正です',
      )
    }
    if (!this.observers.has(observer)) return

    const snapshot = Object.assign(
      Object.create(null) as Record<string, unknown>,
      await this.execute(observer.area, 'get', selectedKeys),
    )
    if (!this.observers.has(observer)) return

    if (observer.initialized) {
      const changes: RawStorageChange[] = []
      for (const name of new Set([
        ...Object.keys(observer.snapshot),
        ...Object.keys(snapshot),
      ])) {
        if (!deepEqual(observer.snapshot[name], snapshot[name])) {
          changes.push({
            key: name,
            oldValue: observer.snapshot[name],
            newValue: snapshot[name],
          })
        }
      }
      if (changes.length > 0) observer.callback(changes)
    }
    observer.snapshot = snapshot
    observer.initialized = true
  }

  watch(
    area: StorageArea,
    prefix: string,
    selectedKeys: string[] | undefined,
    callback: (changes: RawStorageChange[]) => void,
    options?: StorageWatchOptions,
  ): StorageSubscription {
    const observer: PageObserver = {
      area,
      prefix,
      ...(selectedKeys ? { keys: selectedKeys } : {}),
      callback,
      id: crypto.randomUUID(),
      snapshot: {},
      initialized: false,
      onError: (cause) => {
        if (!this.observers.has(observer)) return
        stop()
        try {
          options?.onError?.(toWebextError('storage.watch', cause))
        } catch {
          /* Independent error observer. */
        }
      },
    }
    this.observers.add(observer)
    observer.registration = this.subscribeObserver(observer)

    const stop = createSubscription(
      () => {
        if (!this.observers.delete(observer)) return
        this.pendingRequests++
        void (async () => {
          try {
            try {
              await observer.registration
            } catch {
              /* Remove a possibly accepted watch. */
            }
            await this.getServiceClient().request('storage', {
              operation: 'unwatch',
              id: observer.id,
            })
          } catch {
            /* The privileged peer may already be gone. */
          } finally {
            this.pendingRequests--
            this.releaseIfIdle()
          }
        })()
      },
      observer.registration,
      {
        operation: 'storage.watch',
        cancelMessage: '準備が完了する前にストレージの購読が解除されました',
        ...(options?.onError ? { onError: options.onError } : {}),
      },
    )
    return stop
  }
}
