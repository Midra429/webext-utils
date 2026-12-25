import { WebextError } from './errors'

/**
 * 送受信・保存できる JSON 互換の値です。
 *
 * 有限の数値・文字列・真偽値・`null`、およびそれらからなる配列とプレーンオブジェクトです。
 * `undefined`（トップレベルを除く）・`Date`・`Map`・関数・循環参照などは扱えません
 * （`SERIALIZATION_ERROR`）。
 */
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

const MAX_JSON_NODES = 100_000
const MAX_JSON_DEPTH = 64
const MAX_JSON_BYTES = 1_048_576
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * 値が制限内に収まる JSON 互換の値であることを検査します。
 *
 * getter や `toJSON` を実行しないよう、プロパティディスクリプターを直接確認します。
 */
export function assertJsonValue(
  value: unknown,
  operation = 'messaging',
  allowUndefined = false,
): void {
  if (value === undefined && allowUndefined) return

  const activePath = new Set<object>()
  let visitedNodes = 0

  function fail(): never {
    throw new WebextError(
      'SERIALIZATION_ERROR',
      operation,
      '上限内に収まる JSON 互換の値を指定してください',
    )
  }

  function visit(item: unknown, depth: number): void {
    if (++visitedNodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) fail()
    if (item === null || typeof item === 'string' || typeof item === 'boolean')
      return
    if (typeof item === 'number' && Number.isFinite(item)) return
    if (typeof item !== 'object' || item === null || activePath.has(item))
      fail()

    const prototype: unknown = Object.getPrototypeOf(item)
    if (
      !Array.isArray(item) &&
      prototype !== Object.prototype &&
      prototype !== null
    ) {
      fail()
    }

    activePath.add(item)
    const ownKeys = Reflect.ownKeys(item)
    for (const key of ownKeys) {
      if (Array.isArray(item) && key === 'length') continue
      if (typeof key !== 'string') fail()
      if (Array.isArray(item)) {
        const index = Number(key)
        if (
          !Number.isSafeInteger(index) ||
          index < 0 ||
          String(index) !== key ||
          index >= item.length
        ) {
          fail()
        }
      }
      const descriptor = Object.getOwnPropertyDescriptor(item, key)
      if (!descriptor?.enumerable || !('value' in descriptor)) fail()
      visit(descriptor.value, depth + 1)
    }

    if (Array.isArray(item) && ownKeys.length !== item.length + 1) fail()
    activePath.delete(item)
  }

  try {
    visit(value, 0)
    if (
      new TextEncoder().encode(JSON.stringify(value)).byteLength >
      MAX_JSON_BYTES
    ) {
      fail()
    }
  } catch (error) {
    if (error instanceof WebextError) throw error
    throw new WebextError(
      'SERIALIZATION_ERROR',
      operation,
      'JSON 互換かどうかの検査に失敗しました',
      { cause: error },
    )
  }
}

/** JSON 互換であることを検査し、深いコピーを返します。 */
export function cloneJsonValue<T>(value: T, operation = 'storage'): T {
  assertJsonValue(value, operation)
  return JSON.parse(JSON.stringify(value)) as T
}

/** 2 つの JSON 互換値が構造的に等しいかを判定します。 */
export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (
    !left ||
    !right ||
    typeof left !== 'object' ||
    typeof right !== 'object' ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false
  }
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      deepEqual(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      ),
  )
}

/**
 * プロトタイプ汚染につながるキーを反復走査で拒否します。
 *
 * 再帰を使わないため、どれだけ深く入れ子になったオブジェクトでもスタックオーバーフローしません。
 */
export function rejectUnsafeKeys(value: unknown, onUnsafe: () => never): void {
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const item = stack.pop()
    if (!item || typeof item !== 'object') continue
    for (const key of Object.keys(item)) {
      if (UNSAFE_KEYS.has(key)) onUnsafe()
      stack.push((item as Record<string, unknown>)[key])
    }
  }
}
