import type { ErrorCode } from '../internal/errors'

import { WebextError } from '../internal/errors'

export const STORAGE_META_KEY = '__webext_utils__storage_v1_meta'
export const STORAGE_JOURNAL_KEY = '__webext_utils__storage_v1_journal'
export const STORAGE_SYNC_JOURNAL_KEY =
  '__webext_utils__storage_v1_sync_journal'

/**
 * Top-level keys that some native storage implementations confuse with
 * `Object.prototype` members (Firefox `storage.session` drops `toString`).
 * They are rejected in every browser so behavior stays identical.
 */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(
  Object.getOwnPropertyNames(Object.prototype),
)

const RESERVED_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

export function createStorageError(
  code: ErrorCode,
  message: string,
  cause?: unknown,
): WebextError {
  return new WebextError(
    code,
    'storage',
    message,
    cause === undefined ? undefined : { cause },
  )
}

/** Validates dot-separated segments (used for prefixes and relative keys). */
export function assertStorageSegments(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value
      .split('.')
      .some(
        (segment) =>
          segment.length === 0 ||
          segment.startsWith('__webext_utils') ||
          RESERVED_SEGMENTS.has(segment),
      )
  ) {
    throw createStorageError(
      'INVALID_ARGUMENT',
      'ストレージキーが不正、または予約済みです',
    )
  }
}

/** Validates a full storage key (segments plus top-level restrictions). */
export function assertStorageKey(value: unknown): asserts value is string {
  assertStorageSegments(value)
  if (!value.includes('.') && PROTOTYPE_KEYS.has(value)) {
    throw createStorageError(
      'INVALID_ARGUMENT',
      `"${value}" は最上位のストレージキーに使えません。"app.${value}" のように namespace を付けてください`,
    )
  }
}

/** Joins a namespace prefix and a relative key, validating the result. */
export function joinStorageKey(prefix: string, relativeKey: unknown): string {
  assertStorageSegments(relativeKey)
  const fullKey = prefix ? `${prefix}.${relativeKey}` : relativeKey
  assertStorageKey(fullKey)
  return fullKey
}

/** Returns whether `fullKey` belongs to `prefix` on a dot boundary. */
export function isWithinNamespace(fullKey: string, prefix: string): boolean {
  return !prefix || fullKey.startsWith(`${prefix}.`)
}

/** Validates and deduplicates an array of full storage keys. */
export function parseStorageKeys(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw createStorageError(
      'INVALID_ARGUMENT',
      'ストレージキーの配列を指定してください',
    )
  }
  value.forEach(assertStorageKey)
  return [...new Set(value)] as string[]
}
