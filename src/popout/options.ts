import type { ErrorCode } from '../internal/errors'
import type { PopoutOptions } from './types'

import { asRecord, getNativeMethod, isValidId } from '../internal/browser'
import { POPOUT_PARAM } from '../internal/constants'
import { toClassifiedError, WebextError } from '../internal/errors'
import { getExtensionRootUrl, isExtensionUrl } from '../internal/url'

const ALLOWED_OPTION_KEYS = new Set([
  'source',
  'page',
  'sourceTarget',
  'associatedTabId',
  'width',
  'height',
  'left',
  'top',
  'focused',
  'reuseKey',
  'closeOriginal',
])

export function failPopout(code: ErrorCode, message: string): never {
  throw new WebextError(code, 'popout', message)
}

export function convertPopoutError(cause: unknown): WebextError {
  return toClassifiedError('popout', cause)
}

export async function callPopoutNative(
  path: string[],
  ...args: unknown[]
): Promise<unknown> {
  const method = getNativeMethod(...path)
  if (!method) {
    failPopout('UNSUPPORTED_OPERATION', `${path.join('.')} がありません`)
  }
  try {
    return await method(...args)
  } catch (cause) {
    throw convertPopoutError(cause)
  }
}

export function getPopoutRootUrl(): URL {
  return getExtensionRootUrl('popout')
}

export function normalizePopoutPage(value: unknown): string {
  const base = getPopoutRootUrl()
  let url: URL | undefined
  if (typeof value === 'string' && value.trim()) {
    try {
      url = new URL(value, base)
    } catch {
      /* Rejected below. */
    }
  }
  if (
    !url ||
    !isExtensionUrl(url, base) ||
    url.searchParams.has(POPOUT_PARAM)
  ) {
    failPopout(
      'INVALID_ARGUMENT',
      '予約済みのクエリパラメーターを含まない拡張機能のページを指定してください',
    )
  }
  url.search = url.searchParams.toString()
  return url.href
}

export function assertPopoutId(value: unknown): asserts value is number {
  if (!isValidId(value)) {
    failPopout('INVALID_ARGUMENT', 'ID には 0 以上の整数を指定してください')
  }
}

export function parsePopoutOptions(value: unknown): PopoutOptions {
  const record = asRecord(value)
  if (
    !record ||
    (record.source !== 'popup' && record.source !== 'side-panel') ||
    Object.keys(record).some((key) => !ALLOWED_OPTION_KEYS.has(key))
  ) {
    failPopout('INVALID_ARGUMENT', 'popout のオプションが不正です')
  }

  for (const dimension of ['width', 'height', 'left', 'top'] as const) {
    const num = record[dimension]
    if (
      num !== undefined &&
      (typeof num !== 'number' ||
        !Number.isSafeInteger(num) ||
        ((dimension === 'width' || dimension === 'height') && num <= 0))
    ) {
      failPopout('INVALID_ARGUMENT', `${dimension} が不正です`)
    }
  }

  for (const flag of ['focused', 'closeOriginal'] as const) {
    if (record[flag] !== undefined && typeof record[flag] !== 'boolean') {
      failPopout('INVALID_ARGUMENT', `${flag} が不正です`)
    }
  }

  if (record.associatedTabId !== undefined) {
    assertPopoutId(record.associatedTabId)
  }

  if (
    record.reuseKey !== undefined &&
    (typeof record.reuseKey !== 'string' ||
      !record.reuseKey.trim() ||
      record.reuseKey.length > 256)
  ) {
    failPopout('INVALID_ARGUMENT', 'reuseKey が不正です')
  }

  if (
    record.source === 'side-panel' &&
    (record.sourceTarget !== undefined || record.closeOriginal !== undefined)
  ) {
    failPopout(
      'INVALID_ARGUMENT',
      'sourceTarget と closeOriginal は source: popup でのみ使えます',
    )
  }

  const target = asRecord(record.sourceTarget)
  if (record.sourceTarget !== undefined) {
    const keys = target ? Object.keys(target) : []
    if (
      !target ||
      keys.length !== 1 ||
      (keys[0] !== 'tabId' && keys[0] !== 'windowId')
    ) {
      failPopout(
        'INVALID_ARGUMENT',
        'sourceTarget には ID を 1 つだけ指定してください',
      )
    }
    assertPopoutId(target.tabId ?? target.windowId)
  }

  return {
    ...record,
    ...(record.page === undefined
      ? {}
      : { page: normalizePopoutPage(record.page) }),
    ...(target ? { sourceTarget: { ...target } } : {}),
  } as unknown as PopoutOptions
}
