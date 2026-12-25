import type { PageBridge } from '../messaging/types'
import type { RawStorageChange } from './runtime'
import type {
  MigrationPlan,
  PageStoragePolicy,
  StorageClient,
  StorageOptions,
  StorageSubscription,
  StorageWatchOptions,
} from './types'

import { asRecord } from '../internal/browser'
import { assertJsonValue, cloneJsonValue } from '../internal/json'
import {
  assertStorageKey,
  assertStorageSegments,
  createStorageError,
  joinStorageKey,
  parseStorageKeys,
} from './keys'
import { exposeStorageToPage, PageStorage } from './page-bridge'
import { assertStorageArea, StorageRuntime } from './runtime'

// No native globals, listeners or transports are touched by factory creation.
let sharedRuntime: StorageRuntime | undefined

export function currentStorageRuntime(): StorageRuntime {
  return (sharedRuntime ??= new StorageRuntime())
}

export function createStorageClient<S>(
  options: StorageOptions<S> = {},
  getRuntime: () => StorageRuntime = currentStorageRuntime,
): StorageClient<S> {
  const area = options.area ?? 'local'
  assertStorageArea(area)

  const validators = { ...options.validate } as Record<
    string,
    (value: unknown) => boolean
  >
  for (const [fullKey, validator] of Object.entries(validators)) {
    assertStorageKey(fullKey)
    if (typeof validator !== 'function') {
      throw createStorageError(
        'INVALID_ARGUMENT',
        'validator には関数を指定してください',
      )
    }
  }

  const pageBridge = options.bridge
    ? new PageStorage(options.bridge.channel)
    : undefined

  function validateAndClone(fullKey: string, value: unknown): unknown {
    if (value === undefined) return undefined
    const cloned = cloneJsonValue(value)
    if (!Object.hasOwn(validators, fullKey)) return cloned
    const validator = validators[fullKey]
    if (!validator) return cloned
    let valid: boolean
    try {
      valid = validator(cloned) === true
    } catch (cause) {
      throw createStorageError(
        'VALIDATION_ERROR',
        `validator で例外が発生しました: ${fullKey}`,
        cause,
      )
    }
    if (!valid) {
      throw createStorageError(
        'VALIDATION_ERROR',
        `ストレージの値が不正です: ${fullKey}`,
      )
    }
    return cloned
  }

  function createScopedStore(prefix: string): StorageClient<S> {
    const expandKey = (relativeKey: string) =>
      joinStorageKey(prefix, relativeKey)

    const execute = async (
      operation: 'get' | 'set' | 'remove',
      names: string[],
      values: Record<string, unknown> = {},
    ) => {
      return await (pageBridge
        ? pageBridge.execute(area, operation, names, values)
        : getRuntime().execute(area, operation, names, values))
    }

    async function readKeys(
      names: readonly string[],
    ): Promise<Record<string, unknown>> {
      const expanded = names.map(expandKey)
      const saved = asRecord(await execute('get', expanded))
      if (!saved) {
        throw createStorageError(
          'VALIDATION_ERROR',
          'ストレージの応答が不正です',
        )
      }
      return Object.fromEntries(
        names.map((relativeKey, index) => {
          const fullKey = expanded[index] ?? expandKey(relativeKey)
          const rawValue = Object.hasOwn(saved, fullKey)
            ? saved[fullKey]
            : undefined
          return [relativeKey, validateAndClone(fullKey, rawValue)]
        }),
      )
    }

    async function getMany(
      keysOrDefaults: readonly string[] | Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
      if (Array.isArray(keysOrDefaults)) {
        return await readKeys(keysOrDefaults)
      }
      const defaultsRecord = asRecord(keysOrDefaults)
      if (!defaultsRecord) {
        throw createStorageError(
          'INVALID_ARGUMENT',
          'ストレージキーの配列、またはデフォルト値のオブジェクトを指定してください',
        )
      }
      assertJsonValue(defaultsRecord, 'storage.getMany')
      const entries = Object.entries(defaultsRecord)
      for (const [, defaultValue] of entries) {
        if (defaultValue === undefined) {
          throw createStorageError(
            'SERIALIZATION_ERROR',
            'デフォルト値に undefined は指定できません',
          )
        }
      }
      const names = entries.map(([relativeKey]) => relativeKey)
      const loaded = await readKeys(names)
      return Object.fromEntries(
        entries.map(([relativeKey, defaultValue]) => [
          relativeKey,
          loaded[relativeKey] !== undefined
            ? loaded[relativeKey]
            : validateAndClone(expandKey(relativeKey), defaultValue),
        ]),
      )
    }

    async function setMany(values: Record<string, unknown>): Promise<void> {
      assertJsonValue(values, 'storage.setMany')
      if (!asRecord(values) || Array.isArray(values)) {
        throw createStorageError(
          'INVALID_ARGUMENT',
          'ストレージの値にはオブジェクトを指定してください',
        )
      }
      const expanded = Object.fromEntries(
        Object.entries(values).map(([relativeKey, value]) => {
          const fullKey = expandKey(relativeKey)
          if (value === undefined) {
            throw createStorageError(
              'SERIALIZATION_ERROR',
              'undefined は保存できません',
            )
          }
          return [fullKey, validateAndClone(fullKey, value)]
        }),
      )
      await execute('set', Object.keys(expanded), expanded)
    }

    function watchSelected(
      selectedKeys: string[] | undefined,
      callback: (change: {
        key: string
        oldValue: unknown
        newValue: unknown
      }) => void,
      watchOptions?: StorageWatchOptions,
    ): StorageSubscription {
      if (typeof callback !== 'function') {
        throw createStorageError(
          'INVALID_ARGUMENT',
          'コールバックには関数を指定してください',
        )
      }
      const onChange = (changes: RawStorageChange[]) => {
        for (const change of changes) {
          let oldValue: unknown
          let newValue: unknown
          try {
            oldValue = validateAndClone(change.key, change.oldValue)
            newValue = validateAndClone(change.key, change.newValue)
          } catch {
            continue
          }
          callback({
            key: prefix ? change.key.slice(prefix.length + 1) : change.key,
            oldValue,
            newValue,
          })
        }
      }
      return pageBridge
        ? pageBridge.watch(area, prefix, selectedKeys, onChange, watchOptions)
        : getRuntime().watch(area, prefix, selectedKeys, onChange, watchOptions)
    }

    return {
      async get(relativeKey: string, ...rest: unknown[]) {
        const hasDefault = rest.length > 0
        const defaultValue = rest[0]
        if (hasDefault) {
          if (defaultValue === undefined) {
            throw createStorageError(
              'SERIALIZATION_ERROR',
              'デフォルト値に undefined は指定できません',
            )
          }
          assertJsonValue(defaultValue, 'storage.get')
        }
        const value = (await readKeys([relativeKey]))[relativeKey]
        if (value !== undefined) return value
        return hasDefault
          ? validateAndClone(expandKey(relativeKey), defaultValue)
          : undefined
      },
      getMany,
      async set(relativeKey: string, value: unknown) {
        await setMany({ [relativeKey]: value })
      },
      setMany,
      async remove(relativeKey: string) {
        await execute('remove', [expandKey(relativeKey)])
      },
      async removeMany(names: readonly string[]) {
        if (!Array.isArray(names)) {
          throw createStorageError(
            'INVALID_ARGUMENT',
            'ストレージキーの配列を指定してください',
          )
        }
        await execute('remove', names.map(expandKey))
      },
      namespace(subPrefix: string) {
        assertStorageSegments(subPrefix)
        return createScopedStore(prefix ? `${prefix}.${subPrefix}` : subPrefix)
      },
      watch(
        relativeKey: string,
        callback: (change: { oldValue: unknown; newValue: unknown }) => void,
        watchOptions?: StorageWatchOptions,
      ) {
        if (typeof callback !== 'function') {
          throw createStorageError(
            'INVALID_ARGUMENT',
            'コールバックには関数を指定してください',
          )
        }
        return watchSelected(
          [expandKey(relativeKey)],
          ({ oldValue, newValue }) => callback({ oldValue, newValue }),
          watchOptions,
        )
      },
      watchMany(
        names: readonly string[],
        callback: (change: {
          key: string
          oldValue: unknown
          newValue: unknown
        }) => void,
        watchOptions?: StorageWatchOptions,
      ) {
        if (!Array.isArray(names)) {
          throw createStorageError(
            'INVALID_ARGUMENT',
            'ストレージキーの配列を指定してください',
          )
        }
        const expanded = parseStorageKeys(names.map(expandKey))
        return watchSelected(expanded, callback, watchOptions)
      },
      watchAll(
        callback: (change: {
          key: string
          oldValue: unknown
          newValue: unknown
        }) => void,
        watchOptions?: StorageWatchOptions,
      ) {
        return watchSelected(undefined, callback, watchOptions)
      },
      async migrate(plan: MigrationPlan) {
        if (pageBridge) {
          throw createStorageError(
            'ACCESS_DENIED',
            'MAIN world ではストレージを移行できません',
          )
        }
        if (getRuntime().mode() !== 'direct') {
          throw createStorageError(
            'ACCESS_DENIED',
            'Content Script ではストレージを移行できません',
          )
        }
        return await getRuntime().engine.migrate(area, prefix, plan)
      },
      exposeToPage(targetBridge: PageBridge, policy: PageStoragePolicy<S>) {
        if (pageBridge) {
          throw createStorageError(
            'ACCESS_DENIED',
            'MAIN world ではストレージを公開できません',
          )
        }
        return exposeStorageToPage(
          getRuntime(),
          area,
          prefix,
          targetBridge,
          policy,
        )
      },
    } as unknown as StorageClient<S>
  }

  return createScopedStore('')
}
