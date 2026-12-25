import type { NativePort } from '../internal/browser'
import type { ErrorCode } from '../internal/errors'
import type { MessageSender, MessageTarget } from './types'

import { asRecord, isNativePort, isValidId } from '../internal/browser'
import { VIEW_TARGET_CONTEXTS } from '../internal/constants'
import { isErrorCode, toWebextError, WebextError } from '../internal/errors'
import { assertJsonValue } from '../internal/json'

export const PROTOCOL = '@midra/webext-utils/messaging'
export const PORT_NAME = `${PROTOCOL}/1`
export const RECORD_PREFIX = '__webext_utils_messaging_v1__:'
export const DEFAULT_TIMEOUT_MS = 10_000
export const MAX_TIMEOUT_MS = 2_147_483_647

const VIEW_CONTEXT_SET: ReadonlySet<string> = new Set(VIEW_TARGET_CONTEXTS)

export type DeliveryMode = 'send' | 'notify' | 'all'

export interface WireRequest {
  protocol: typeof PROTOCOL
  version: 1
  type: 'request'
  id: string
  deadline: number
  name: string
  target: MessageTarget
  mode: DeliveryMode
  page?: boolean
  data?: unknown
}

export interface EndpointRecord {
  instanceId: string
  generation: number
  context: MessageTarget['context']
  names: string[]
  tabId?: number
  frameId?: number
  windowId?: number
  documentId?: string
  world?: 'ISOLATED' | 'MAIN'
}

export type WireReply = {
  protocol: typeof PROTOCOL
  version: 1
  type: 'reply'
  id: string
} & (
  | { ok: true; value?: unknown }
  | { ok: false; error: { code: ErrorCode; message: string } }
)

export function createMessagingError(
  code: ErrorCode,
  message: string,
): WebextError {
  return new WebextError(code, 'messaging', message)
}

export function createWireMessage(
  type: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { protocol: PROTOCOL, version: 1, type, ...extra }
}

export function parseEnvelope(
  value: unknown,
): Record<string, unknown> | undefined {
  const record = asRecord(value)
  if (record?.protocol !== PROTOCOL) return undefined
  assertJsonValue(value, 'messaging')
  if (record.version !== 1 || typeof record.type !== 'string') {
    throw createMessagingError(
      'VALIDATION_ERROR',
      '対応していない messaging プロトコルです',
    )
  }
  return record
}

export function assertMessageName(
  value: unknown,
  allowInternal = false,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    (value.startsWith('__webext_utils') && !allowInternal)
  ) {
    throw createMessagingError('INVALID_ARGUMENT', 'メッセージ名が不正です')
  }
}

export function assertTimeoutMs(value: unknown): asserts value is number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_MS
  ) {
    throw createMessagingError(
      'INVALID_ARGUMENT',
      'timeoutMs にはタイマーで使える正の有限値を指定してください',
    )
  }
}

export function assertNativePort(value: unknown): NativePort {
  if (!isNativePort(value)) {
    throw createMessagingError('VALIDATION_ERROR', 'ブラウザの Port が不正です')
  }
  return value
}

export function parseMessageTarget(value: unknown): MessageTarget {
  const record = asRecord(value)
  if (!record) {
    throw createMessagingError('INVALID_ARGUMENT', '宛先が指定されていません')
  }

  const allowedKeys = new Set(['context'])
  if (record.context === 'content-script') {
    for (const key of [
      'tabId',
      'frameId',
      'world',
      'documentId',
      'instanceId',
    ]) {
      allowedKeys.add(key)
    }
    if (
      !isValidId(record.tabId) ||
      (record.world !== undefined &&
        record.world !== 'ISOLATED' &&
        record.world !== 'MAIN')
    ) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'Content Script の宛先が不正です',
      )
    }
  } else if (
    typeof record.context === 'string' &&
    VIEW_CONTEXT_SET.has(record.context)
  ) {
    for (const key of ['tabId', 'windowId', 'documentId', 'instanceId']) {
      allowedKeys.add(key)
    }
  } else if (record.context !== 'background') {
    throw createMessagingError('INVALID_ARGUMENT', '宛先の実行場所が不明です')
  }

  for (const [key, fieldValue] of Object.entries(record)) {
    if (!allowedKeys.has(key)) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        `この宛先では使えないフィールドです: ${key}`,
      )
    }
    if (
      (key === 'tabId' || key === 'frameId' || key === 'windowId') &&
      !isValidId(fieldValue)
    ) {
      throw createMessagingError('INVALID_ARGUMENT', `${key} が不正です`)
    }
    if (
      (key === 'documentId' || key === 'instanceId') &&
      (typeof fieldValue !== 'string' || fieldValue.length === 0)
    ) {
      throw createMessagingError('INVALID_ARGUMENT', `${key} が不正です`)
    }
  }

  return { ...record } as unknown as MessageTarget
}

export function parseWireRequest(value: unknown): WireRequest {
  const record = parseEnvelope(value)
  if (
    !record ||
    record.type !== 'request' ||
    typeof record.id !== 'string' ||
    record.id.length === 0 ||
    record.id.length > 128 ||
    typeof record.deadline !== 'number' ||
    !Number.isFinite(record.deadline) ||
    record.deadline > Date.now() + MAX_TIMEOUT_MS ||
    (record.page !== undefined && typeof record.page !== 'boolean') ||
    (record.mode !== 'send' &&
      record.mode !== 'notify' &&
      record.mode !== 'all')
  ) {
    throw createMessagingError('VALIDATION_ERROR', '要求の形式が不正です')
  }
  assertMessageName(record.name, true)
  parseMessageTarget(record.target)
  return record as unknown as WireRequest
}

export function createSuccessReply(id: string, value: unknown): WireReply {
  assertJsonValue(value, 'messaging.response', true)
  return {
    ...createWireMessage('reply'),
    id,
    ok: true,
    ...(value === undefined ? {} : { value }),
  } as WireReply
}

export function createFailureReply(id: string, error: unknown): WireReply {
  const webextError = toWebextError('messaging', error)
  return {
    ...createWireMessage('reply'),
    id,
    ok: false,
    error: { code: webextError.code, message: webextError.message },
  } as WireReply
}

export function unwrapWireReply(value: unknown, expectedId: string): unknown {
  const record = parseEnvelope(value)
  if (
    !record ||
    record.type !== 'reply' ||
    record.id !== expectedId ||
    typeof record.ok !== 'boolean'
  ) {
    throw createMessagingError('VALIDATION_ERROR', '応答の形式が不正です')
  }
  if (record.ok) return record.value
  const errorInfo = asRecord(record.error)
  if (
    !errorInfo ||
    !isErrorCode(errorInfo.code) ||
    typeof errorInfo.message !== 'string'
  ) {
    throw createMessagingError('VALIDATION_ERROR', '応答のエラー情報が不正です')
  }
  throw createMessagingError(errorInfo.code, errorInfo.message)
}

export function parseNativeSender(
  value: unknown,
  extensionId: unknown,
): MessageSender {
  const record = asRecord(value)
  if (!record || typeof record.id !== 'string' || record.id !== extensionId) {
    throw createMessagingError(
      'ACCESS_DENIED',
      '送信元がこの拡張機能ではありません',
    )
  }
  const tab = asRecord(record.tab)
  return {
    id: record.id,
    trust: 'extension',
    context: isValidId(tab?.id) ? 'content-script' : 'extension-page',
    ...(isValidId(tab?.id) ? { tabId: tab.id } : {}),
    ...(isValidId(tab?.windowId) ? { windowId: tab.windowId } : {}),
    ...(isValidId(record.frameId) ? { frameId: record.frameId } : {}),
    ...(typeof record.documentId === 'string'
      ? { documentId: record.documentId }
      : {}),
    ...(typeof record.url === 'string' ? { url: record.url } : {}),
  }
}

export function isReceivingEndMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message ===
      'Could not establish connection. Receiving end does not exist.' ||
      error.message ===
        'Could not establish connection. Receiving end does not exist')
  )
}

export async function withDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
  ...cancellationGroups: Set<(error: WebextError) => void>[]
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel!: (error: WebextError) => void
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        cancel = reject
        for (const group of cancellationGroups) group.add(cancel)
        timer = setTimeout(
          () =>
            reject(
              createMessagingError(
                'TIMEOUT',
                'messaging の応答期限を過ぎました',
              ),
            ),
          Math.max(0, deadlineMs - Date.now()),
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
    for (const group of cancellationGroups) group.delete(cancel)
  }
}

export function matchesTarget(
  endpoint: EndpointRecord,
  target: MessageTarget,
  isBroadcast: boolean,
): boolean {
  if (endpoint.context !== target.context) return false
  for (const key of [
    'tabId',
    'windowId',
    'instanceId',
    'documentId',
  ] as const) {
    if (
      key in target &&
      target[key as keyof MessageTarget] !== undefined &&
      target[key as keyof MessageTarget] !== endpoint[key]
    ) {
      return false
    }
  }
  if (target.context === 'content-script') {
    if ((target.world ?? 'ISOLATED') !== endpoint.world) return false
    if (
      (target.frameId !== undefined || !isBroadcast) &&
      (target.frameId ?? 0) !== endpoint.frameId
    ) {
      return false
    }
  }
  return true
}
