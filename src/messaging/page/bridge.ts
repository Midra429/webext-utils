import type { MessageHub } from '../hub'
import type { MessageTarget, PageBridge } from '../types'

import {
  assertMessageName,
  createMessagingError,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  parseMessageTarget,
  withDeadline,
} from '../protocol'
import { PagePeer } from './peer'
import { serviceHosts } from './services'
import { assertChannelName, PageEnvironment } from './wire'

export interface RuntimeMessageRule {
  target?: MessageTarget
  validateData?: (value: unknown) => boolean
  validateResponse?: (value: unknown) => boolean
}

export interface RuntimePolicy {
  channel: string
  allowedOrigins: readonly string[]
  fromPage?: Record<string, RuntimeMessageRule>
  toPage?: Record<string, RuntimeMessageRule>
}

interface NormalizedPolicy {
  channel: string
  allowedOrigins: readonly string[]
  fromPage: Record<string, RuntimeMessageRule>
  toPage: Record<string, RuntimeMessageRule>
}

const installations = new WeakMap<object, Set<string>>()

/**
 * Work started by a page reaches the shared Background. Each document's work
 * runs one at a time (across all of its channels), so a page that floods the
 * bridge only queues work in its own process instead of loading the
 * Background with concurrent requests.
 */
const documentQueues = new WeakMap<object, Promise<unknown>>()

function serializeByDocument<T>(
  document: object,
  work: () => Promise<T>,
): Promise<T> {
  const task = (documentQueues.get(document) ?? Promise.resolve())
    .catch(() => {})
    .then(work)
  documentQueues.set(document, task)
  return task
}

function normalizeHttpOrigin(value: string): string {
  const url = new URL(value)
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.origin === 'null' ||
    url.username ||
    url.password
  ) {
    throw createMessagingError(
      'ACCESS_DENIED',
      'ページのオリジンは HTTP(S) でなければなりません',
    )
  }
  return url.origin
}

function validateDataValue(rule: RuntimeMessageRule, value: unknown): void {
  if (!rule.validateData) {
    if (value === undefined) return
    throw createMessagingError(
      'VALIDATION_ERROR',
      'ページとの通信データが検証に通りませんでした',
    )
  }
  try {
    if (rule.validateData(value) === true) return
  } catch {
    /* A validator failure never crosses into the page. */
  }
  throw createMessagingError(
    'VALIDATION_ERROR',
    'ページとの通信データが検証に通りませんでした',
  )
}

function sanitizeResponseValue(
  rule: RuntimeMessageRule,
  value: unknown,
): unknown {
  // Void responses without an explicit validator discard any value so
  // TypeScript's `() => number` assignability to `() => void` cannot leak data.
  if (!rule.validateResponse) return undefined
  try {
    if (rule.validateResponse(value) === true) return value
  } catch {
    /* A validator failure never crosses into the page. */
  }
  throw createMessagingError(
    'VALIDATION_ERROR',
    'ページとの通信データが検証に通りませんでした',
  )
}

function isSameTarget(left: unknown, right: MessageTarget): boolean {
  const normalize = (value: unknown) => {
    const parsed = parseMessageTarget(value)
    return parsed.context === 'content-script'
      ? {
          ...parsed,
          world: parsed.world ?? 'ISOLATED',
          frameId: parsed.frameId ?? 0,
        }
      : parsed
  }
  const normalizedLeft = normalize(left)
  const normalizedRight = normalize(right)
  return (
    Object.keys(normalizedLeft).length ===
      Object.keys(normalizedRight).length &&
    Object.entries(normalizedLeft).every(
      ([key, value]) =>
        value === (normalizedRight as unknown as Record<string, unknown>)[key],
    )
  )
}

export class IsolatedBridge extends PagePeer implements PageBridge {
  private proxyHub: MessageHub
  private owner = {}
  private subscriptions: (() => void)[] = []
  /** IDs of requests in progress; a reused ID would mix up replies. */
  private activeIds = new Set<string>()
  private registeredNames: string[] = []
  private policy: NormalizedPolicy

  constructor(
    private hub: MessageHub,
    options: RuntimePolicy,
    page = new PageEnvironment(),
    private onDisposed = () => {},
  ) {
    super(options.channel, page, true)
    assertChannelName(options.channel)
    this.proxyHub = hub.pageHub()

    // Copy policy maps/targets: subsequent caller mutation cannot widen authority.
    const copyRules = (
      rules: Record<string, RuntimeMessageRule> | undefined,
      isFromPage: boolean,
    ) => {
      const result = Object.create(null) as Record<string, RuntimeMessageRule>
      if (!rules) return result
      for (const [messageName, rule] of Object.entries(rules)) {
        assertMessageName(messageName)
        if (
          !rule ||
          (rule.validateData !== undefined &&
            typeof rule.validateData !== 'function') ||
          (rule.validateResponse !== undefined &&
            typeof rule.validateResponse !== 'function')
        ) {
          throw createMessagingError(
            'INVALID_ARGUMENT',
            'validateData と validateResponse には関数を指定してください',
          )
        }
        result[messageName] = {
          ...(rule.validateData ? { validateData: rule.validateData } : {}),
          ...(rule.validateResponse
            ? { validateResponse: rule.validateResponse }
            : {}),
          ...(isFromPage
            ? { target: { ...parseMessageTarget(rule.target) } }
            : {}),
        }
      }
      return result
    }

    this.policy = {
      channel: options.channel,
      fromPage: copyRules(options.fromPage, true),
      toPage: copyRules(options.toPage, false),
      allowedOrigins: options.allowedOrigins.map(normalizeHttpOrigin),
    }

    this.verifyOrigin()
    const installed = installations.get(page.document) ?? new Set<string>()
    if (installed.has(this.channel)) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'このチャネルのブリッジはすでに設置されています',
      )
    }
    installed.add(this.channel)
    installations.set(page.document, installed)
    serviceHosts.set(this, new Map())
    this.attach()
  }

  private verifyOrigin(): void {
    // globalThis.origin reflects sandbox opacity; location.origin alone does not.
    const actualOrigin = this.page.origin()
    if (
      actualOrigin === 'null' ||
      normalizeHttpOrigin(actualOrigin) !==
        normalizeHttpOrigin(this.page.href()) ||
      !this.policy.allowedOrigins.includes(normalizeHttpOrigin(actualOrigin))
    ) {
      throw createMessagingError(
        'ACCESS_DENIED',
        'このページのオリジンは許可されていません',
      )
    }
  }

  private admitRequest(id: string): void {
    this.verifyOrigin()
    if (this.activeIds.has(id)) {
      throw createMessagingError(
        'VALIDATION_ERROR',
        'ページの要求 ID が重複しています',
      )
    }
    this.activeIds.add(id)
  }

  /** Time left of a page request that may have waited in the queue. */
  private remainingTimeoutMs(receivedAt: number, timeoutMs: number): number {
    const remaining = timeoutMs - (Date.now() - receivedAt)
    if (remaining <= 0) {
      throw createMessagingError(
        'TIMEOUT',
        'ページの要求が待機中に期限切れになりました',
      )
    }
    return remaining
  }

  protected async handleMessage(
    record: Record<string, unknown>,
  ): Promise<void> {
    const id = String(record.id)
    const epoch = this.epoch
    const receivedAt = Date.now()
    const isCurrent = () =>
      epoch === this.epoch && !this.stopped && !this.suspended
    let admitted = false

    try {
      this.admitRequest(id)
      admitted = true

      if (record.type === 'hello') {
        if (
          !Array.isArray(record.names) ||
          record.names.length > 1024 ||
          !record.names.every(
            (name) =>
              typeof name === 'string' &&
              Object.hasOwn(this.policy.toPage, name),
          ) ||
          new Set(record.names).size !== record.names.length
        ) {
          throw createMessagingError(
            'ACCESS_DENIED',
            'このハンドラーはページに許可されていません',
          )
        }

        const names = record.names as string[]
        await serializeByDocument(this.page.document, async () => {
          if (!isCurrent()) return
          if (this.session && this.session !== record.session) this.reset()
          const sessionChanged = this.session !== record.session
          this.session = String(record.session)
          if (sessionChanged) {
            for (const service of serviceHosts.get(this)?.values() ?? []) {
              service.reset()
            }
            this.clearSubscriptions()
          }

          const namesChanged =
            names.length !== this.registeredNames.length ||
            names.some((name) => !this.registeredNames.includes(name))
          if (namesChanged) this.clearSubscriptions()

          for (const messageName of namesChanged ? names : []) {
            const rule = this.policy.toPage[messageName]
            if (!rule) continue
            this.subscriptions.push(
              this.proxyHub.on(
                this.owner,
                messageName,
                async (data, sender, wireRequest) => {
                  this.verifyOrigin()
                  validateDataValue(rule, data)
                  const rawResponse = this.unwrapResult(
                    await this.exchange(
                      'request',
                      {
                        name: messageName,
                        mode: 'send',
                        timeoutMs: Math.max(
                          1,
                          wireRequest.deadline - Date.now(),
                        ),
                        ...(data === undefined ? {} : { data }),
                        // Minimize sender metadata exposed to the untrusted page realm
                        // so URLs, query parameters, popout tokens, and tab IDs never leak.
                        sender: {
                          id: sender.id,
                          context: sender.context,
                          trust: sender.trust,
                        },
                      },
                      Math.max(1, wireRequest.deadline - Date.now()),
                    ),
                  )
                  this.verifyOrigin()
                  return sanitizeResponseValue(rule, rawResponse)
                },
              ),
            )
          }

          this.registeredNames = [...names]
          await this.proxyHub.ready()
          if (
            this.stopped ||
            this.suspended ||
            this.session !== record.session
          ) {
            return
          }
          this.respond(id, undefined)
        })
        return
      }

      if (record.session !== this.session) return

      if (record.type === 'service') {
        const service = serviceHosts.get(this)?.get(String(record.name))
        if (!service) {
          throw createMessagingError(
            'ACCESS_DENIED',
            'このサービスはページに公開されていません',
          )
        }

        const value = await serializeByDocument(
          this.page.document,
          async () => {
            if (!isCurrent()) {
              throw createMessagingError(
                'TRANSPORT_CLOSED',
                'ブリッジが切断されました',
              )
            }
            return await withDeadline(
              service.request(record.data, (data) => {
                this.verifyOrigin()
                if (isCurrent()) {
                  this.emit('service-event', crypto.randomUUID(), {
                    name: record.name,
                    data,
                  })
                }
              }),
              Date.now() +
                this.remainingTimeoutMs(receivedAt, DEFAULT_TIMEOUT_MS),
              this.cancellations,
            )
          },
        )
        this.verifyOrigin()
        if (isCurrent()) this.respond(id, value)
        return
      }

      if (record.type === 'close') {
        this.suspend()
        this.reset()
        this.session = ''
        return
      }

      if (record.type !== 'request') {
        throw createMessagingError('ACCESS_DENIED', 'ページの操作が不正です')
      }

      assertMessageName(record.name)
      if (
        record.sender !== undefined ||
        (record.mode !== 'send' && record.mode !== 'notify') ||
        !Object.hasOwn(this.policy.fromPage, record.name)
      ) {
        throw createMessagingError(
          'ACCESS_DENIED',
          'この操作はページに許可されていません',
        )
      }

      const rule = this.policy.fromPage[record.name]
      if (!rule?.target) {
        throw createMessagingError(
          'ACCESS_DENIED',
          'この操作はページに許可されていません',
        )
      }
      const fixedTarget = rule.target
      if (
        record.target !== undefined &&
        !isSameTarget(record.target, fixedTarget)
      ) {
        throw createMessagingError(
          'ACCESS_DENIED',
          'この操作の宛先はポリシーで固定されています',
        )
      }

      validateDataValue(rule, record.data)
      const timeoutMs = record.timeoutMs ?? DEFAULT_TIMEOUT_MS
      if (
        typeof timeoutMs !== 'number' ||
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > MAX_TIMEOUT_MS
      ) {
        throw createMessagingError(
          'INVALID_ARGUMENT',
          'ページのタイムアウトが不正です',
        )
      }

      const messageName = record.name
      const rawValue = await serializeByDocument(
        this.page.document,
        async () => {
          if (!isCurrent()) {
            throw createMessagingError(
              'TRANSPORT_CLOSED',
              'ブリッジが切断されました',
            )
          }
          const remaining = this.remainingTimeoutMs(receivedAt, timeoutMs)
          return await withDeadline(
            this.hub.send({
              name: messageName,
              data: record.data,
              target: fixedTarget,
              timeoutMs: remaining,
              mode: record.mode as 'send' | 'notify',
              cancellations: this.cancellations,
              fromPage: true,
            }),
            Date.now() + remaining,
            this.cancellations,
          )
        },
      )

      const sanitized = sanitizeResponseValue(rule, rawValue)
      if (isCurrent()) this.respond(id, sanitized)
    } catch (error) {
      if (isCurrent()) {
        // For initial handshakes, echo only the correlation session, never sender input.
        const previousSession = this.session
        if (record.type === 'hello') this.session = String(record.session)
        try {
          this.reject(id, error)
        } finally {
          this.session = previousSession
        }
      }
    } finally {
      if (admitted) this.activeIds.delete(id)
    }
  }

  private clearSubscriptions(): void {
    for (const stop of this.subscriptions) stop()
    this.subscriptions = []
    this.registeredNames = []
  }

  protected suspend(): void {
    for (const service of serviceHosts.get(this)?.values() ?? []) {
      service.reset()
    }
    this.clearSubscriptions()
    this.proxyHub.dispose(this.owner)
  }

  protected resume(): void {
    this.session = ''
  }

  override dispose(): void {
    if (this.stopped) return
    try {
      if (this.session && !this.suspended) {
        this.emit('close', crypto.randomUUID())
      }
    } catch {
      /* Page teardown. */
    }
    super.dispose()
    serviceHosts.delete(this)
    installations.get(this.page.document)?.delete(this.channel)
    this.onDisposed()
  }
}
