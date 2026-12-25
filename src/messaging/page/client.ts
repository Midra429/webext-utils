import type { WebextError } from '../../internal/errors'
import type { Subscription } from '../../internal/types'
import type {
  MessageSender,
  MessageTarget,
  MessagingClient,
  ScopedMessagingClient,
  TargetSendOptions,
} from '../types'

import { asRecord } from '../../internal/browser'
import { assertJsonValue } from '../../internal/json'
import {
  assertMessageName,
  assertTimeoutMs,
  createMessagingError,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  parseMessageTarget,
  withDeadline,
} from '../protocol'
import { PagePeer } from './peer'
import { serviceClients } from './services'
import { assertChannelName, encodePageMessage, PageEnvironment } from './wire'

type PageMessageHandler = (data: unknown, sender: MessageSender) => unknown

const clientsByDocument = new WeakMap<object, Map<string, PageClient>>()
const registeredNamesByDocument = new WeakMap<object, Map<string, object>>()

interface PageSendOptions {
  target?: MessageTarget
  timeoutMs?: number
  ignoreMissing?: boolean
}

export class PageClient extends PagePeer {
  private handlers = new Map<
    string,
    {
      owner: object
      handler: PageMessageHandler
      pending: Set<(error: WebextError) => void>
      cancelReady?: (error: WebextError) => void
    }
  >()
  private owners = new Set<object>()
  private connecting: Promise<void> | undefined
  private revision = 0
  private acceptedRevision = -1
  private inFlightIds = new Set<string>()
  private serviceListeners = new Map<
    object,
    { name: string; callback: (value: unknown) => void }
  >()
  private reconnectListeners = new Set<() => void>()

  private constructor(channel: string, page: PageEnvironment) {
    super(channel, page, false)
    this.session = crypto.randomUUID()
    this.attach()
  }

  static create<O>(
    channel: string,
    page = new PageEnvironment(),
  ): MessagingClient<O> {
    assertChannelName(channel)
    const channels =
      clientsByDocument.get(page.document) ?? new Map<string, PageClient>()
    clientsByDocument.set(page.document, channels)
    let shared = channels.get(channel)
    if (!shared || shared.stopped) {
      shared = new PageClient(channel, page)
      channels.set(channel, shared)
    }
    return shared.createClientHandle<O>()
  }

  private createClientHandle<O>(): MessagingClient<O> {
    const owner = {}
    this.owners.add(owner)
    let disposed = false
    const cancellations = new Set<(error: WebextError) => void>()

    const assertActive = () => {
      if (disposed || this.stopped || this.suspended) {
        throw createMessagingError(
          'TRANSPORT_CLOSED',
          'ページのクライアントは閉じています',
        )
      }
    }

    const sendRequest = async (
      messageName: string,
      data: unknown,
      options: PageSendOptions = {},
      mode: 'send' | 'notify' = 'send',
    ) => {
      assertActive()
      assertMessageName(messageName)
      assertJsonValue(data, 'page.send', true)

      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
      if (
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > MAX_TIMEOUT_MS ||
        (options.ignoreMissing !== undefined &&
          typeof options.ignoreMissing !== 'boolean')
      ) {
        throw createMessagingError(
          'INVALID_ARGUMENT',
          'ページからの送信オプションが不正です',
        )
      }
      if (options.target) parseMessageTarget(options.target)
      encodePageMessage({ data: data === undefined ? null : data })

      // Validate before initiating a handshake or dispatch.
      const startedAt = Date.now()
      try {
        return await withDeadline(
          (async () => {
            await this.ready()
            assertActive()
            if (Date.now() >= startedAt + timeoutMs) {
              throw createMessagingError(
                'TIMEOUT',
                'ページからの送信が期限を過ぎました',
              )
            }
            const remaining = Math.max(1, timeoutMs - (Date.now() - startedAt))
            const value = this.unwrapResult(
              await this.exchange(
                'request',
                {
                  name: messageName,
                  mode,
                  timeoutMs: remaining,
                  ...(data === undefined ? {} : { data }),
                  ...(options.target ? { target: options.target } : {}),
                },
                remaining,
                cancellations,
              ),
            )
            return options.ignoreMissing ? { delivered: true, value } : value
          })(),
          startedAt + timeoutMs,
          cancellations,
        )
      } catch (error) {
        if (
          options.ignoreMissing &&
          error instanceof Error &&
          'code' in error &&
          error.code === 'NO_RECEIVER'
        ) {
          return { delivered: false }
        }
        throw error
      }
    }

    const createScoped = (
      target: MessageTarget,
      sendOptions?: TargetSendOptions,
    ): ScopedMessagingClient<O> => {
      assertActive()
      const validatedTarget = parseMessageTarget(target)
      let timeoutMs: number | undefined
      if (sendOptions !== undefined) {
        const record = asRecord(sendOptions)
        if (!record || Object.keys(record).some((key) => key !== 'timeoutMs')) {
          throw createMessagingError(
            'INVALID_ARGUMENT',
            '送信オプションは { timeoutMs?: number } の形で指定してください',
          )
        }
        if (record.timeoutMs !== undefined) {
          assertTimeoutMs(record.timeoutMs)
          timeoutMs = record.timeoutMs
        }
      }

      const baseOptions: PageSendOptions = {
        target: validatedTarget,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      }

      const scoped = {
        send: (name: string, data?: unknown) =>
          sendRequest(name, data, baseOptions, 'send'),
        trySend: (name: string, data?: unknown) =>
          sendRequest(
            name,
            data,
            { ...baseOptions, ignoreMissing: true },
            'send',
          ),
        notify: (name: string, data?: unknown) =>
          sendRequest(name, data, baseOptions, 'notify'),
        tryNotify: (name: string, data?: unknown) =>
          sendRequest(
            name,
            data,
            { ...baseOptions, ignoreMissing: true },
            'notify',
          ),
        notifyAll: () =>
          Promise.resolve().then(() => {
            assertActive()
            throw createMessagingError(
              'ACCESS_DENIED',
              'ページからの一斉送信は許可されていません',
            )
          }),
      }
      return scoped as unknown as ScopedMessagingClient<O>
    }

    const client = {
      send: (name: string, data?: unknown) =>
        sendRequest(name, data, {}, 'send'),
      trySend: (name: string, data?: unknown) =>
        sendRequest(name, data, { ignoreMissing: true }, 'send'),
      notify: (name: string, data?: unknown) =>
        sendRequest(name, data, {}, 'notify'),
      tryNotify: (name: string, data?: unknown) =>
        sendRequest(name, data, { ignoreMissing: true }, 'notify'),
      to: (target: MessageTarget, sendOptions?: TargetSendOptions) =>
        createScoped(target, sendOptions),
      installPageBridge: () => {
        throw createMessagingError(
          'ACCESS_DENIED',
          'MAIN world ではブリッジを設置できません',
        )
      },
      on: (messageName: string, handler: PageMessageHandler): Subscription => {
        assertActive()
        assertMessageName(messageName)
        if (typeof handler !== 'function') {
          throw createMessagingError(
            'INVALID_ARGUMENT',
            'ハンドラーには関数を指定してください',
          )
        }
        const registered =
          registeredNamesByDocument.get(this.page.document) ??
          new Map<string, object>()
        registeredNamesByDocument.set(this.page.document, registered)
        if (registered.has(messageName)) {
          throw createMessagingError(
            'INVALID_ARGUMENT',
            'この実行環境では、このメッセージ名のハンドラーがすでに登録されています',
          )
        }
        let subscribed = true
        let settled = false
        let rejectCancelled!: (error: WebextError) => void
        const cancelled = new Promise<never>((_, reject) => {
          rejectCancelled = reject
        })

        registered.set(messageName, owner)
        this.handlers.set(messageName, {
          owner,
          handler,
          pending: new Set(),
          cancelReady: (error) => {
            if (!settled) rejectCancelled(error)
          },
        })
        this.revision++

        const registration = Promise.resolve().then(async () => {
          if (!subscribed || disposed || this.stopped) return
          await this.ready()
        })

        const ready = Promise.race([registration, cancelled])
        void ready.then(
          () => {
            settled = true
          },
          () => {
            settled = true
          },
        )

        const unsubscribe = () => {
          if (!subscribed) return
          subscribed = false
          if (!settled) {
            rejectCancelled(
              createMessagingError(
                'TRANSPORT_CLOSED',
                '準備が完了する前にページのハンドラー登録が解除されました',
              ),
            )
          }
          const entry = this.handlers.get(messageName)
          if (entry?.owner === owner) {
            for (const cancel of entry.pending) {
              cancel(
                createMessagingError(
                  'TRANSPORT_CLOSED',
                  'ページのハンドラー登録が解除されました',
                ),
              )
            }
            this.handlers.delete(messageName)
            registered.delete(messageName)
            this.revision++
            if (!this.stopped && !this.suspended) {
              void this.ready().catch(() => {})
            }
          }
        }
        return Object.assign(unsubscribe, { ready })
      },
      ready: async () => {
        assertActive()
        await withDeadline(
          this.ready(),
          Date.now() + DEFAULT_TIMEOUT_MS,
          cancellations,
        )
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        for (const cancel of cancellations) {
          cancel(
            createMessagingError(
              'TRANSPORT_CLOSED',
              'ページのクライアントが破棄されました',
            ),
          )
        }
        cancellations.clear()
        this.owners.delete(owner)
        for (const [messageName, entry] of this.handlers) {
          if (entry.owner === owner) {
            entry.cancelReady?.(
              createMessagingError(
                'TRANSPORT_CLOSED',
                'ページのクライアントが破棄されました',
              ),
            )
            for (const cancel of entry.pending) {
              cancel(
                createMessagingError(
                  'TRANSPORT_CLOSED',
                  'ページの受信側が破棄されました',
                ),
              )
            }
            this.handlers.delete(messageName)
            registeredNamesByDocument
              .get(this.page.document)
              ?.delete(messageName)
            this.revision++
          }
        }
        if (this.owners.size === 0) this.dispose()
        else if (!this.stopped && !this.suspended) {
          void this.ready().catch(() => {})
        }
      },
    } as unknown as MessagingClient<O>

    serviceClients.set(client, {
      request: async (serviceName, data) => {
        assertActive()
        assertJsonValue(data, 'page.service')
        encodePageMessage({ data })
        await this.ready()
        assertActive()
        return this.unwrapResult(
          await this.exchange(
            'service',
            { name: serviceName, data },
            DEFAULT_TIMEOUT_MS,
            cancellations,
          ),
        )
      },
      listen: (serviceName, callback) => {
        assertActive()
        const token = {}
        this.serviceListeners.set(token, { name: serviceName, callback })
        return () => {
          this.serviceListeners.delete(token)
        }
      },
      reconnect: (callback) => {
        this.reconnectListeners.add(callback)
        return () => {
          this.reconnectListeners.delete(callback)
        }
      },
      dispose: () => client.dispose(),
    })

    return client
  }

  async ready(): Promise<void> {
    if (this.stopped || this.suspended) {
      throw createMessagingError('TRANSPORT_CLOSED', 'ブリッジは閉じています')
    }
    if (this.connecting) await this.connecting
    if (this.acceptedRevision === this.revision) return

    const targetRevision = this.revision
    const connect = async () => {
      for (const waitMs of [250, 1000, 8750]) {
        try {
          this.unwrapResult(
            await this.exchange(
              'hello',
              { names: [...this.handlers.keys()] },
              waitMs,
            ),
          )
          this.acceptedRevision = targetRevision
          return
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'TIMEOUT'
            ) ||
            waitMs === 8750
          ) {
            throw error
          }
        }
      }
    }

    const task = connect()
    this.connecting = task
    try {
      await task
    } finally {
      if (this.connecting === task) this.connecting = undefined
    }
    if (this.acceptedRevision !== this.revision) await this.ready()
  }

  protected async handleMessage(
    record: Record<string, unknown>,
  ): Promise<void> {
    if (record.session !== this.session) return

    if (record.type === 'close') {
      this.reset()
      this.acceptedRevision = -1
      for (const callback of this.reconnectListeners) callback()
      return
    }

    if (record.type === 'service-event') {
      for (const listener of this.serviceListeners.values()) {
        if (listener.name === record.name) {
          try {
            listener.callback(record.data)
          } catch {
            /* Observer owns its errors. */
          }
        }
      }
      return
    }

    if (record.type !== 'request') return

    const id = String(record.id)
    const epoch = this.epoch
    try {
      if (this.inFlightIds.has(id)) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          'ページへの要求 ID が重複しています',
        )
      }
      this.inFlightIds.add(id)
      assertMessageName(record.name)
      const entry = this.handlers.get(record.name)
      if (!entry) {
        throw createMessagingError(
          'NO_RECEIVER',
          'ページにハンドラーが登録されていません',
        )
      }

      const sender = asRecord(record.sender)
      if (
        !sender ||
        typeof sender.id !== 'string' ||
        (sender.trust !== 'extension' && sender.trust !== 'page') ||
        (sender.context !== 'background' &&
          sender.context !== 'content-script' &&
          sender.context !== 'extension-page')
      ) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          'ページへの要求の送信元情報が不正です',
        )
      }

      const timeoutMs = record.timeoutMs ?? DEFAULT_TIMEOUT_MS
      if (
        typeof timeoutMs !== 'number' ||
        !Number.isFinite(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > MAX_TIMEOUT_MS
      ) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          'ページへの要求のタイムアウトが不正です',
        )
      }

      const value = await withDeadline(
        Promise.resolve().then(async () => {
          try {
            return await entry.handler(
              record.data,
              sender as unknown as MessageSender,
            )
          } catch {
            throw createMessagingError(
              'HANDLER_ERROR',
              'ページのハンドラーで例外が発生しました',
            )
          }
        }),
        Date.now() + timeoutMs,
        this.cancellations,
        entry.pending,
      )

      if (
        epoch === this.epoch &&
        this.handlers.get(record.name) === entry &&
        !this.stopped &&
        !this.suspended
      ) {
        this.respond(id, value)
      }
    } catch (error) {
      if (epoch === this.epoch && !this.stopped && !this.suspended) {
        this.reject(id, error)
      }
    } finally {
      this.inFlightIds.delete(id)
    }
  }

  protected suspend(): void {
    try {
      if (!this.suspended) this.emit('close', crypto.randomUUID())
    } catch {
      /* Teardown. */
    }
    this.acceptedRevision = -1
    this.connecting = undefined
    this.session = crypto.randomUUID()
    this.inFlightIds.clear()
  }

  protected resume(): void {
    void this.ready().catch(() => {})
    for (const callback of this.reconnectListeners) callback()
  }

  override dispose(): void {
    if (this.stopped) return
    super.dispose()
    for (const messageName of this.handlers.keys()) {
      registeredNamesByDocument.get(this.page.document)?.delete(messageName)
    }
    this.handlers.clear()
    this.serviceListeners.clear()
    this.reconnectListeners.clear()
    clientsByDocument.get(this.page.document)?.delete(this.channel)
  }
}
