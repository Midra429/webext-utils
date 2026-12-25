import type { JsonValue } from '../internal/json'
import type {
  MigrationDraft,
  MigrationPlan,
  MigrationResult,
  StorageArea,
} from './types'

import { asRecord } from '../internal/browser'
import { classifyNativeError, WebextError } from '../internal/errors'
import { cloneJsonValue, deepEqual } from '../internal/json'
import { BrowserEnvironment } from '../messaging/environment'
import {
  assertStorageKey,
  assertStorageSegments,
  createStorageError,
  isWithinNamespace,
  joinStorageKey,
  STORAGE_JOURNAL_KEY,
  STORAGE_META_KEY,
  STORAGE_SYNC_JOURNAL_KEY,
} from './keys'

type VersionMap = Record<string, number>

interface JournalEntry {
  key: string
  before?: JsonValue
  after?: JsonValue
}

interface MigrationJournal {
  id: string
  prefix: string
  from: number
  to: number
  entries: JournalEntry[]
}

export class StorageEngine {
  private migratingAreas = new Set<StorageArea>()

  constructor(
    readonly env = new BrowserEnvironment(),
    readonly locks: () => LockManager | undefined = () =>
      globalThis.navigator?.locks,
  ) {}

  async call(
    area: StorageArea,
    method: string,
    ...args: unknown[]
  ): Promise<unknown> {
    const fn = this.env.method('storage', area, method)
    if (!fn) {
      throw createStorageError(
        area === 'session' ? 'UNSUPPORTED_OPERATION' : 'PERMISSION_DENIED',
        `storage.${area}.${method} を使えません`,
      )
    }
    try {
      return await fn(...args)
    } catch (cause) {
      if (cause instanceof WebextError) throw cause
      throw createStorageError(
        classifyNativeError(cause),
        `storage.${area}.${method} が失敗しました`,
        cause,
      )
    }
  }

  async read(
    area: StorageArea,
    names: string[] | null,
  ): Promise<Record<string, unknown>> {
    const value = asRecord(await this.call(area, 'get', names))
    if (!value) {
      throw createStorageError(
        'NATIVE_ERROR',
        'ブラウザのストレージの応答が不正です',
      )
    }
    // Native storage returns ordinary objects; absent keys must not resolve to
    // Object.prototype members such as toString or valueOf.
    return Object.assign(Object.create(null) as Record<string, unknown>, value)
  }

  async locked<T>(
    area: StorageArea,
    task: () => Promise<T>,
    allowReentry = false,
  ): Promise<T> {
    if (!allowReentry && this.migratingAreas.has(area)) {
      throw createStorageError(
        'MIGRATION_FAILED',
        '移行ステップの中から公開 API でストレージを操作することはできません',
      )
    }

    const locks = this.locks()
    if (!locks || typeof locks.request !== 'function') {
      throw createStorageError(
        'UNSUPPORTED_OPERATION',
        'ストレージの排他制御には Web Locks が必要です',
      )
    }

    let entered = false
    try {
      return await locks.request(
        `__webext_utils__storage_v1_${area}`,
        async () => {
          entered = true
          await this.recover(area)
          return await task()
        },
      )
    } catch (cause) {
      if (cause instanceof WebextError) throw cause
      throw createStorageError(
        entered ? 'NATIVE_ERROR' : 'UNSUPPORTED_OPERATION',
        'ストレージの Web Locks による排他制御に失敗しました',
        cause,
      )
    }
  }

  private async readVersions(area: StorageArea): Promise<VersionMap> {
    const raw = (await this.read(area, [STORAGE_META_KEY]))[STORAGE_META_KEY]
    if (raw === undefined) return Object.create(null) as VersionMap
    const record = asRecord(raw)
    if (
      !record ||
      Object.entries(record).some(
        ([prefix, version]) =>
          (prefix !== '' &&
            (() => {
              try {
                assertStorageSegments(prefix)
                return false
              } catch {
                return true
              }
            })()) ||
          !Number.isSafeInteger(version) ||
          (version as number) < 0,
      )
    ) {
      throw createStorageError(
        'MIGRATION_CONFLICT',
        'ストレージのバージョン情報が不正です',
      )
    }
    return Object.assign(Object.create(null), record) as VersionMap
  }

  private getJournalLocation(area: StorageArea): [StorageArea, string] {
    return area === 'sync'
      ? ['local', STORAGE_SYNC_JOURNAL_KEY]
      : [area, STORAGE_JOURNAL_KEY]
  }

  private async recover(area: StorageArea): Promise<void> {
    const [journalArea, journalKey] = this.getJournalLocation(area)
    const raw = (await this.read(journalArea, [journalKey]))[journalKey]
    if (raw === undefined) return

    const record = asRecord(raw)
    if (
      !record ||
      typeof record.id !== 'string' ||
      typeof record.prefix !== 'string' ||
      !Number.isSafeInteger(record.from) ||
      !Number.isSafeInteger(record.to) ||
      (record.from as number) < 0 ||
      (record.to as number) <= (record.from as number) ||
      !Array.isArray(record.entries)
    ) {
      throw createStorageError(
        'MIGRATION_CONFLICT',
        'ストレージの移行ジャーナルが不正です',
      )
    }

    const journal = record as unknown as MigrationJournal
    if (journal.prefix) assertStorageSegments(journal.prefix)

    const seenKeys = new Set<string>()
    for (const entry of journal.entries) {
      if (!asRecord(entry)) {
        throw createStorageError(
          'MIGRATION_CONFLICT',
          'ジャーナルの項目が不正です',
        )
      }
      assertStorageKey(entry.key)
      if (
        !isWithinNamespace(entry.key, journal.prefix) ||
        seenKeys.has(entry.key)
      ) {
        throw createStorageError(
          'MIGRATION_CONFLICT',
          'ジャーナルに移行対象の namespace 外のキーがあります',
        )
      }
      seenKeys.add(entry.key)
      if (Object.hasOwn(entry, 'before')) cloneJsonValue(entry.before)
      if (Object.hasOwn(entry, 'after')) cloneJsonValue(entry.after)
    }

    const versions = await this.readVersions(area)
    const currentVersion = versions[journal.prefix] ?? 0
    if (currentVersion !== journal.from && currentVersion !== journal.to) {
      throw createStorageError(
        'MIGRATION_CONFLICT',
        '移行中にバージョンが外部から変更されました',
      )
    }

    // The version is committed only after the data was verified, so a leftover
    // journal has no role left. Later changes are ordinary data: keep them.
    if (currentVersion === journal.from) {
      const currentValues = await this.read(area, [...seenKeys])
      for (const entry of journal.entries) {
        if (
          !deepEqual(currentValues[entry.key], entry.after) &&
          !deepEqual(currentValues[entry.key], entry.before)
        ) {
          throw createStorageError(
            'MIGRATION_CONFLICT',
            `移行中にデータが外部から変更されました: ${entry.key}`,
          )
        }
      }

      const valuesToSet = Object.fromEntries(
        journal.entries
          .filter((entry) => Object.hasOwn(entry, 'after'))
          .map((entry) => [entry.key, entry.after]),
      )
      const keysToRemove = journal.entries
        .filter((entry) => !Object.hasOwn(entry, 'after'))
        .map((entry) => entry.key)

      if (Object.keys(valuesToSet).length > 0) {
        await this.call(area, 'set', valuesToSet)
      }
      if (keysToRemove.length > 0) {
        await this.call(area, 'remove', keysToRemove)
      }

      const verified = await this.read(area, [...seenKeys])
      if (
        journal.entries.some(
          (entry) => !deepEqual(verified[entry.key], entry.after),
        )
      ) {
        throw createStorageError(
          'MIGRATION_CONFLICT',
          '移行後に読み戻した値が書き込んだ値と一致しません',
        )
      }

      // Sync and direct native writers do not participate in our lock. Re-read
      // metadata before committing so an observed remote version is never lost.
      const finalVersions = await this.readVersions(area)
      const finalVersion = finalVersions[journal.prefix] ?? 0
      if (finalVersion !== journal.from && finalVersion !== journal.to) {
        throw createStorageError(
          'MIGRATION_CONFLICT',
          '移行を確定する前にバージョンが変更されました',
        )
      }
      finalVersions[journal.prefix] = journal.to
      await this.call(area, 'set', { [STORAGE_META_KEY]: finalVersions })
    }

    await this.call(journalArea, 'remove', journalKey)
  }

  async migrate(
    area: StorageArea,
    prefix: string,
    plan: MigrationPlan,
  ): Promise<MigrationResult> {
    if (
      !plan ||
      !Number.isSafeInteger(plan.version) ||
      plan.version < 0 ||
      !asRecord(plan.steps)
    ) {
      throw createStorageError('INVALID_ARGUMENT', '移行計画が不正です')
    }
    if (area === 'sync' && plan.allowNonAtomicSync !== true) {
      throw createStorageError(
        'UNSUPPORTED_OPERATION',
        'sync 領域の移行には allowNonAtomicSync: true が必要です',
      )
    }

    const steps = { ...plan.steps }
    const targetVersion = plan.version

    return await this.locked(area, async () => {
      const versions = await this.readVersions(area)
      for (const registeredPrefix of Object.keys(versions)) {
        if (
          registeredPrefix !== prefix &&
          (!registeredPrefix ||
            !prefix ||
            isWithinNamespace(registeredPrefix, prefix) ||
            isWithinNamespace(prefix, registeredPrefix))
        ) {
          throw createStorageError(
            'INVALID_ARGUMENT',
            '移行の namespace が重複しています',
          )
        }
      }

      const fromVersion = versions[prefix] ?? 0
      if (fromVersion > targetVersion) {
        throw createStorageError(
          'SCHEMA_TOO_NEW',
          '保存済みのスキーマがこの移行計画より新しいバージョンです',
        )
      }
      for (
        let stepNumber = fromVersion + 1;
        stepNumber <= targetVersion;
        stepNumber++
      ) {
        if (typeof steps[stepNumber] !== 'function') {
          throw createStorageError(
            'INVALID_ARGUMENT',
            `移行ステップ ${stepNumber} がありません`,
          )
        }
      }
      if (fromVersion === targetVersion) {
        return { fromVersion, toVersion: targetVersion, applied: [] }
      }

      const snapshot = await this.read(area, null)
      const original = Object.create(null) as Record<string, unknown>
      // The JSON bound applies to a value, never to an entire native area.
      const draft = Object.create(null) as Record<string, JsonValue>
      for (const [storageKey, value] of Object.entries(snapshot)) {
        if (
          storageKey.startsWith('__webext_utils') ||
          !isWithinNamespace(storageKey, prefix)
        ) {
          continue
        }
        original[storageKey] = value
        draft[storageKey] = cloneJsonValue(value) as JsonValue
      }

      let draftOpen = true
      const assertDraftOpen = () => {
        if (!draftOpen) {
          throw createStorageError(
            'MIGRATION_FAILED',
            '移行の下書き（draft）はすでに閉じられています',
          )
        }
      }

      const draftApi: MigrationDraft = {
        get: (relativeKey) => {
          assertDraftOpen()
          const value = draft[joinStorageKey(prefix, relativeKey)]
          return value === undefined ? undefined : cloneJsonValue(value)
        },
        set: (relativeKey, value) => {
          assertDraftOpen()
          draft[joinStorageKey(prefix, relativeKey)] = cloneJsonValue(value)
        },
        remove: (relativeKey) => {
          assertDraftOpen()
          delete draft[joinStorageKey(prefix, relativeKey)]
        },
      }

      const applied: number[] = []
      this.migratingAreas.add(area)
      try {
        for (
          let stepNumber = fromVersion + 1;
          stepNumber <= targetVersion;
          stepNumber++
        ) {
          const step = steps[stepNumber]
          if (!step) {
            throw createStorageError(
              'INVALID_ARGUMENT',
              `移行ステップ ${stepNumber} がありません`,
            )
          }
          try {
            await step(draftApi)
            applied.push(stepNumber)
          } catch (cause) {
            throw new WebextError(
              'MIGRATION_FAILED',
              'storage.migrate',
              `移行ステップ ${stepNumber} が失敗しました`,
              { cause, details: { step: stepNumber } },
            )
          }
        }
      } finally {
        draftOpen = false
        this.migratingAreas.delete(area)
      }

      const entries: JournalEntry[] = []
      for (const storageKey of new Set([
        ...Object.keys(original),
        ...Object.keys(draft),
      ])) {
        if (deepEqual(original[storageKey], draft[storageKey])) continue
        entries.push({
          key: storageKey,
          ...(original[storageKey] === undefined
            ? {}
            : { before: original[storageKey] as JsonValue }),
          ...(draft[storageKey] === undefined
            ? {}
            : { after: draft[storageKey] }),
        })
      }

      const journal: MigrationJournal = {
        id: crypto.randomUUID(),
        prefix,
        from: fromVersion,
        to: targetVersion,
        entries,
      }

      const [journalArea, journalKey] = this.getJournalLocation(area)
      // Check the journal and every intermediate write before changing data.
      const journalSnapshot =
        journalArea === area ? snapshot : await this.read(journalArea, null)
      const hasUnlimitedLocal =
        (area === 'local' || journalArea === 'local') &&
        Boolean(this.env.method('permissions', 'contains')) &&
        (await this.env.call(['permissions', 'contains'], {
          permissions: ['unlimitedStorage'],
        })) === true

      const stagedJournal = { ...journalSnapshot, [journalKey]: journal }
      this.checkQuota(journalArea, stagedJournal, hasUnlimitedLocal)

      const updatedData = {
        ...(journalArea === area ? stagedJournal : snapshot),
        ...draft,
      }
      // recover() writes updated values before deleting old keys, then metadata.
      this.checkQuota(area, updatedData, hasUnlimitedLocal)

      for (const storageKey of Object.keys(original)) {
        if (!Object.hasOwn(draft, storageKey)) delete updatedData[storageKey]
      }
      this.checkQuota(
        area,
        {
          ...updatedData,
          [STORAGE_META_KEY]: { ...versions, [prefix]: targetVersion },
        },
        hasUnlimitedLocal,
      )

      await this.call(journalArea, 'set', { [journalKey]: journal })
      await this.recover(area)
      return { fromVersion, toVersion: targetVersion, applied }
    })
  }

  private checkQuota(
    area: StorageArea,
    values: Record<string, unknown>,
    hasUnlimitedLocal: boolean,
  ): void {
    const encoder = new TextEncoder()
    const entries = Object.entries(values)
    const sizes = entries.map(
      ([storageKey, value]) =>
        encoder.encode(storageKey).byteLength +
        encoder.encode(JSON.stringify(value)).byteLength,
    )

    // Prefer the native constants, including raised quotas where provided.
    const nativeTotal = this.env.value('storage', area, 'QUOTA_BYTES')
    // Firefox local uses a dynamic disk quota, not Chrome's fixed local cap.
    // Unknown/disk quotas and unlimitedStorage still use the native check.
    const totalLimit =
      area === 'local' && hasUnlimitedLocal
        ? Infinity
        : typeof nativeTotal === 'number'
          ? nativeTotal
          : area === 'sync'
            ? 102_400
            : area === 'session'
              ? 10_485_760
              : Infinity
    const nativePerItem = this.env.value(
      'storage',
      area,
      'QUOTA_BYTES_PER_ITEM',
    )
    const nativeMaxItems = this.env.value('storage', area, 'MAX_ITEMS')

    const totalBytes = sizes.reduce((sum, size) => sum + size, 0)
    const perItemLimit =
      typeof nativePerItem === 'number' ? nativePerItem : 8_192
    const maxItemsLimit =
      typeof nativeMaxItems === 'number' ? nativeMaxItems : 512

    if (
      totalBytes > totalLimit ||
      (area === 'sync' &&
        (sizes.some((size) => size > perItemLimit) ||
          entries.length > maxItemsLimit))
    ) {
      throw createStorageError(
        'QUOTA_EXCEEDED',
        '移行データと復旧用のジャーナルがブラウザの保存容量を超えます',
      )
    }
  }
}
