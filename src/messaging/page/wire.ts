import { asRecord } from '../../internal/browser'
import { assertJsonValue, rejectUnsafeKeys } from '../../internal/json'
import { createMessagingError } from '../protocol'

export const PAGE_PROTOCOL = '@midra/webext-utils/page'

export function assertChannelName(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw createMessagingError(
      'INVALID_ARGUMENT',
      'ページのチャネル名が不正です',
    )
  }
}

export function getPageEventName(channel: string, incoming: boolean): string {
  return `${PAGE_PROTOCOL}/1/${channel}/${incoming ? 'from-page' : 'to-page'}`
}

function failUnsafeKey(): never {
  throw createMessagingError(
    'VALIDATION_ERROR',
    'ページのオブジェクトに安全でないキーが含まれています',
  )
}

/**
 * Serializes an outgoing page message. It uses the same JSON contract as all
 * extension messaging, so nothing larger can be relayed to the Background.
 */
export function encodePageMessage(value: unknown): string {
  assertJsonValue(value, 'messaging')
  rejectUnsafeKeys(value, failUnsafeKey)
  return JSON.stringify(value)
}

const ALLOWED_FIELDS_BY_TYPE: Record<string, readonly string[]> = {
  hello: ['names'],
  ready: [],
  close: [],
  request: ['name', 'data', 'mode', 'target', 'timeoutMs', 'sender'],
  reply: ['ok', 'value', 'error'],
  service: ['name', 'data'],
  'service-event': ['name', 'data'],
}

/**
 * Parses an incoming page message. Its cost stays in the page's own process;
 * anything forwarded to the Background is checked again by messaging.
 */
export function decodePageMessage(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') {
    throw createMessagingError(
      'VALIDATION_ERROR',
      'ページイベントの detail が不正です',
    )
  }
  const parsed: unknown = JSON.parse(raw)
  rejectUnsafeKeys(parsed, failUnsafeKey)
  const record = asRecord(parsed)
  if (
    !record ||
    record.protocol !== PAGE_PROTOCOL ||
    record.version !== 1 ||
    (record.direction !== 'from-page' && record.direction !== 'to-page') ||
    typeof record.id !== 'string' ||
    record.id.length === 0 ||
    record.id.length > 128 ||
    typeof record.session !== 'string' ||
    record.session.length === 0 ||
    record.session.length > 128
  ) {
    throw createMessagingError(
      'VALIDATION_ERROR',
      'ページのメッセージ形式が不正です',
    )
  }

  const extraFields =
    typeof record.type === 'string'
      ? ALLOWED_FIELDS_BY_TYPE[record.type]
      : undefined
  if (!extraFields) {
    throw createMessagingError('VALIDATION_ERROR', 'ページのコマンドが不正です')
  }

  const allowedKeys = new Set([
    'protocol',
    'version',
    'direction',
    'type',
    'id',
    'session',
    ...extraFields,
  ])
  if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
    throw createMessagingError(
      'VALIDATION_ERROR',
      'ページのメッセージに不明なフィールドがあります',
    )
  }
  return record
}

/** Only touches browser globals when a bridge is explicitly used. */
export class PageEnvironment {
  document = globalThis.document
  window = globalThis.window

  origin(): string {
    return globalThis.origin
  }

  href(): string {
    return globalThis.location.href
  }

  emit(type: string, detail: string): void {
    this.document.dispatchEvent(new CustomEvent(type, { detail }))
  }
}
