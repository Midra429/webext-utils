import type { NativePort } from '../internal/browser'
import type { Subscription, Unsubscribe } from '../internal/types'
import type {
  DeliveryMode,
  EndpointRecord,
  WireReply,
  WireRequest,
} from './protocol'
import type { MessageSender, MessageTarget } from './types'

import { asRecord, observeNativePort } from '../internal/browser'
import { toWebextError, WebextError } from '../internal/errors'
import { assertJsonValue } from '../internal/json'
import { BrowserEnvironment } from './environment'
import {
  assertMessageName,
  assertNativePort,
  assertTimeoutMs,
  createFailureReply,
  createMessagingError,
  createSuccessReply,
  createWireMessage,
  DEFAULT_TIMEOUT_MS,
  isReceivingEndMissing,
  parseEnvelope,
  parseMessageTarget,
  parseWireRequest,
  PORT_NAME,
  PROTOCOL,
  unwrapWireReply,
  withDeadline,
} from './protocol'
import { Router } from './router'

export type RawMessageHandler = (
  data: unknown,
  sender: MessageSender,
  request: WireRequest,
) => unknown

export interface HubSendOptions {
  name: string
  data?: unknown
  target?: MessageTarget
  timeoutMs?: number
  ignoreMissing?: boolean
  mode: DeliveryMode
  cancellations?: Set<(error: WebextError) => void>
  fromPage?: boolean
  internal?: boolean
}

interface HandlerEntry {
  owner: object
  handler: RawMessageHandler
  pending: Set<(error: WebextError) => void>
  cancelReady?: (error: WebextError) => void
}

export class MessageHub {
  private handlers = new Map<string, HandlerEntry>()
  private instanceId = ''
  private generation = 0
  private desiredRevision = 0
  private syncedRevision = -1
  private router: Router | undefined
  private explicitBackground = false
  private internalRouterUsers = 0
  private connection: NativePort | undefined
  private endpoint: EndpointRecord | undefined
  private removePortListeners: (() => void) | undefined
  private removeControlListener: (() => void) | undefined
  private pendingControls = new Map<
    string,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >()
  private registration: Promise<void> = Promise.resolve()
  private registrationError: unknown
  private registrationObservers = new Set<(error: unknown) => void>()
  private disconnectObservers = new Set<(sender: MessageSender) => void>()
  private updating: Promise<void> | undefined
  private pendingConnections = new Set<(error: WebextError) => void>()

  constructor(
    private env = new BrowserEnvironment(),
    private pageProxy = false,
  ) {}

  observeRegistrationErrors(callback: (error: unknown) => void): Unsubscribe {
    this.registrationObservers.add(callback)
    return () => {
      this.registrationObservers.delete(callback)
    }
  }

  observeDisconnects(callback: (sender: MessageSender) => void): Unsubscribe {
    this.disconnectObservers.add(callback)
    return () => {
      this.disconnectObservers.delete(callback)
    }
  }

  pageHub(): MessageHub {
    const context = this.env.context.get()
    if (context.kind !== 'content-script' || context.world !== 'ISOLATED') {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'ブリッジは ISOLATED world の Content Script でのみ設置できます',
      )
    }
    return new MessageHub(this.env, true)
  }

  private startRouterIfNeeded(): Router {
    if (this.router) return this.router
    const router = new Router(
      this.env,
      (wireRequest, sender) => this.dispatch(wireRequest, sender),
      (sender) => {
        for (const callback of this.disconnectObservers) {
          try {
            callback(sender)
          } catch {
            /* Independent lifecycle observers. */
          }
        }
      },
    )
    try {
      router.start()
    } catch (error) {
      router.stop()
      throw error
    }
    this.router = router
    return router
  }

  private stopRouterIfUnused(): void {
    if (this.explicitBackground || this.internalRouterUsers > 0) return
    const router = this.router
    if (!router) return
    this.router = undefined
    router.stop()
    for (const cancel of this.pendingConnections) {
      cancel(createMessagingError('TRANSPORT_CLOSED', 'ルーターが停止しました'))
    }
  }

  /** Background のルーターを明示的に起動します（二重起動はエラー）。 */
  startBackground(): Unsubscribe {
    if (this.explicitBackground) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'Background のルーターはすでに起動しています',
      )
    }
    if (this.env.context.get().kind !== 'background') {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'startMessagingBackground() は Background で呼び出してください',
      )
    }
    this.startRouterIfNeeded()
    this.explicitBackground = true
    let active = true
    return () => {
      if (!active) return
      active = false
      this.explicitBackground = false
      this.stopRouterIfUnused()
    }
  }

  /**
   * 内部サービス（storage / popout）用に Background のルーターを確保します。
   * すでに起動していればそのまま共有し、すべての利用者が解除されたときに停止します。
   */
  ensureBackgroundRouter(): Unsubscribe {
    if (this.env.context.get().kind !== 'background') {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'Background のサービス登録は Background で呼び出してください',
      )
    }
    this.startRouterIfNeeded()
    this.internalRouterUsers++
    let active = true
    return () => {
      if (!active) return
      active = false
      this.internalRouterUsers = Math.max(0, this.internalRouterUsers - 1)
      this.stopRouterIfUnused()
    }
  }

  on(
    owner: object,
    messageName: string,
    handler: RawMessageHandler,
    internal = false,
  ): Subscription {
    assertMessageName(messageName, internal)
    if (typeof handler !== 'function') {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'ハンドラーには関数を指定してください',
      )
    }
    if (this.handlers.has(messageName)) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'この実行環境では、このメッセージ名のハンドラーがすでに登録されています',
      )
    }

    const context = this.env.context.get()
    if (context.kind === 'unknown') {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        '実行場所を特定できないため、ハンドラーを登録できません',
      )
    }
    if (context.kind === 'content-script' && context.world === 'MAIN') {
      throw createMessagingError(
        'UNSUPPORTED_OPERATION',
        'MAIN world ではブリッジが必要です',
      )
    }

    this.instanceId ||= crypto.randomUUID()
    let active = true
    let settled = false
    let rejectCancelled!: (error: WebextError) => void
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = reject
    })

    const entry: HandlerEntry = {
      owner,
      handler,
      pending: new Set(),
      cancelReady: (error) => {
        if (!settled) rejectCancelled(error)
      },
    }
    this.handlers.set(messageName, entry)
    this.desiredRevision++

    try {
      if (context.kind !== 'background') this.ensureReconnectListener()
    } catch (error) {
      this.handlers.delete(messageName)
      this.desiredRevision++
      throw error
    }

    const registrationTask = this.scheduleRegistration()

    const ready = Promise.race([
      registrationTask.then(() => {
        if (this.env.context.get().kind === 'background' && !this.router) {
          throw createMessagingError(
            'ROUTER_UNAVAILABLE',
            'Background のルーターが起動していません',
          )
        }
      }),
      cancelled,
    ])

    void ready.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    const unsubscribe: Unsubscribe = () => {
      if (!active) return
      active = false
      if (!settled) {
        rejectCancelled(
          createMessagingError(
            'TRANSPORT_CLOSED',
            '準備が完了する前にハンドラーの登録が解除されました',
          ),
        )
      }
      if (this.handlers.get(messageName) === entry) {
        for (const cancel of entry.pending) {
          cancel(
            createMessagingError(
              'TRANSPORT_CLOSED',
              'ハンドラーの登録が解除されました',
            ),
          )
        }
        this.handlers.delete(messageName)
        this.desiredRevision++
        void this.scheduleRegistration()
      }
    }

    return Object.assign(unsubscribe, { ready })
  }

  dispose(owner: object): void {
    let changed = false
    for (const [messageName, entry] of this.handlers) {
      if (entry.owner === owner) {
        entry.cancelReady?.(
          createMessagingError('TRANSPORT_CLOSED', '受信側が破棄されました'),
        )
        for (const cancel of entry.pending) {
          cancel(
            createMessagingError('TRANSPORT_CLOSED', '受信側が破棄されました'),
          )
        }
        this.handlers.delete(messageName)
        changed = true
      }
    }
    if (changed) {
      this.desiredRevision++
      void this.scheduleRegistration()
    }
  }

  private scheduleRegistration(): Promise<void> {
    // Attach rejection handling immediately; ready/send observes registration errors.
    const previous = this.registration
    const next = (async () => {
      try {
        await previous
      } catch {
        /* A later explicit update can recover. */
      }
      this.registrationError = undefined
      try {
        await this.updateRegistration(Date.now() + DEFAULT_TIMEOUT_MS)
      } catch (error) {
        this.registrationError = error
        throw error
      }
    })()
    this.registration = next
    void next.catch(() => {})
    return next
  }

  async ready(deadlineMs = Date.now() + DEFAULT_TIMEOUT_MS): Promise<void> {
    if (this.env.context.get().kind === 'unknown') {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'messaging の実行場所を特定できません',
      )
    }

    try {
      let snapshot: Promise<void>
      do {
        snapshot = this.registration
        await withDeadline(snapshot, deadlineMs)
      } while (snapshot !== this.registration)
      if (this.updating) await withDeadline(this.updating, deadlineMs)
    } catch (error) {
      if (Date.now() >= deadlineMs) throw error
    }

    if (
      this.handlers.size > 0 &&
      this.env.context.get().kind === 'background' &&
      !this.router
    ) {
      throw createMessagingError(
        'ROUTER_UNAVAILABLE',
        'Background のルーターが起動していません',
      )
    }

    if (
      this.registrationError ||
      (this.handlers.size > 0 && !this.router && !this.connection) ||
      (this.env.context.get().kind !== 'background' &&
        this.syncedRevision !== this.desiredRevision)
    ) {
      let lastError: unknown
      for (const delay of [0, 25, 100]) {
        if (delay > 0) {
          await withDeadline(
            new Promise((resolve) => setTimeout(resolve, delay)),
            deadlineMs,
          )
        }
        try {
          await this.updateRegistration(deadlineMs)
          this.registrationError = undefined
          return
        } catch (error) {
          lastError = error
        }
      }
      throw lastError
    }
  }

  private ensureReconnectListener(): void {
    if (this.removeControlListener) return
    this.removeControlListener = this.env.listen(
      ['runtime', 'onMessage'],
      (value, nativeSender, respond) => {
        const record = asRecord(value)
        if (
          record?.protocol !== PROTOCOL ||
          record.type !== 'reconnect' ||
          record.instanceId !== this.instanceId ||
          this.handlers.size === 0
        ) {
          return
        }
        if (typeof respond !== 'function') return
        const sendResponse = respond as (reply: unknown) => void

        void (async () => {
          const id = typeof record.id === 'string' ? record.id : ''
          try {
            parseEnvelope(value)
            this.env.sender(nativeSender)
            if (
              !id ||
              typeof record.deadline !== 'number' ||
              record.deadline <= Date.now()
            ) {
              throw createMessagingError(
                'VALIDATION_ERROR',
                '再接続の制御メッセージが不正です',
              )
            }
            await this.ready(record.deadline)
            sendResponse(createSuccessReply(id, undefined))
          } catch (error) {
            sendResponse(createFailureReply(id, error))
          }
        })()
        return true
      },
    )
  }

  private connectPort(): NativePort {
    if (this.connection) return this.connection
    const connect = this.env.method('runtime', 'connect')
    if (!connect) {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'runtime.connect がありません',
      )
    }
    const port = assertNativePort(connect({ name: PORT_NAME }))
    this.connection = port
    this.removePortListeners = observeNativePort(
      port,
      (value) => {
        void this.handlePortMessage(port, value)
      },
      () => {
        this.env.value('runtime', 'lastError')
        if (this.connection !== port) return
        this.removePortListeners?.()
        this.removePortListeners = undefined
        this.connection = undefined
        this.syncedRevision = -1
        for (const pending of this.pendingControls.values()) {
          pending.reject(
            createMessagingError(
              'TRANSPORT_CLOSED',
              '登録用の Port が切断されました',
            ),
          )
        }
        this.pendingControls.clear()
        for (const cancel of this.pendingConnections) {
          cancel(
            createMessagingError(
              'TRANSPORT_CLOSED',
              '受信用の Port が切断されました',
            ),
          )
        }
        // Keep only the passive reconnect listener. No idle retries or heartbeat.
      },
    )
    return port
  }

  private async handlePortMessage(
    port: NativePort,
    value: unknown,
  ): Promise<void> {
    const rawId = asRecord(value)?.id
    const messageId = typeof rawId === 'string' ? rawId : ''
    try {
      const record = parseEnvelope(value)
      if (!record || !messageId) return

      if (record.type === 'reply') {
        const pending = this.pendingControls.get(messageId)
        if (pending) {
          this.pendingControls.delete(messageId)
          pending.resolve(value)
        }
        return
      }

      if (
        record.type !== 'deliver' ||
        record.instanceId !== this.instanceId ||
        this.connection !== port
      ) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          '配信メッセージが不正です',
        )
      }

      const wireRequest = parseWireRequest(record.request)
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
          'ブラウザの送信元情報が不正です',
        )
      }

      const response = await this.dispatch(
        wireRequest,
        sender as unknown as MessageSender,
      )
      if (!response.ok && response.error.code === 'NO_RECEIVER') {
        throw createMessagingError(
          'TRANSPORT_CLOSED',
          '選択した受信ハンドラーは解除されています',
        )
      }
      const result = unwrapWireReply(response, wireRequest.id)
      if (this.connection === port && wireRequest.deadline > Date.now()) {
        port.postMessage(createSuccessReply(messageId, result))
      }
    } catch (error) {
      if (messageId && this.connection === port) {
        try {
          port.postMessage(createFailureReply(messageId, error))
        } catch {
          /* Port owner handles disconnect. */
        }
      }
    }
  }

  private async updateRegistration(deadlineMs: number): Promise<void> {
    while (true) {
      if (this.updating) {
        await withDeadline(this.updating, deadlineMs)
        if (
          this.syncedRevision === this.desiredRevision &&
          (this.handlers.size === 0 || this.connection || this.router)
        ) {
          return
        }
      }
      const task = this.performRegistrationUpdate(deadlineMs)
      this.updating = task
      try {
        await task
      } finally {
        if (this.updating === task) this.updating = undefined
      }
      if (
        this.env.context.get().kind === 'background' ||
        this.syncedRevision === this.desiredRevision
      ) {
        return
      }
    }
  }

  private async performRegistrationUpdate(deadlineMs: number): Promise<void> {
    const context = this.env.context.get()
    if (context.kind === 'background') return

    const targetRevision = this.desiredRevision
    if (this.handlers.size === 0 && !this.connection && !this.endpoint) {
      this.removeControlListener?.()
      this.removeControlListener = undefined
      this.syncedRevision = targetRevision
      return
    }

    if (!this.endpoint) {
      const resolved = await withDeadline(
        this.env.context.resolve(),
        deadlineMs,
      )
      if (resolved.kind === 'unknown' || resolved.kind === 'background') {
        throw createMessagingError(
          'CONTEXT_UNAVAILABLE',
          '受信側の実行場所を特定できません',
        )
      }
      if (resolved.kind === 'content-script' && resolved.world === 'MAIN') {
        throw createMessagingError(
          'UNSUPPORTED_OPERATION',
          'MAIN world ではブリッジが必要です',
        )
      }
      this.endpoint = {
        instanceId: this.instanceId,
        generation: 0,
        names: [],
        context: resolved.kind,
        ...(resolved.kind === 'content-script'
          ? {
              world: this.pageProxy ? ('MAIN' as const) : ('ISOLATED' as const),
            }
          : {}),
      }
    }

    const port = this.connectPort()
    const controlId = crypto.randomUUID()
    const endpoint: EndpointRecord = {
      ...this.endpoint,
      generation: ++this.generation,
      names: [...this.handlers.keys()],
    }

    try {
      const ack = await withDeadline(
        new Promise<unknown>((resolve, reject) => {
          this.pendingControls.set(controlId, { resolve, reject })
          try {
            port.postMessage(
              createWireMessage(
                endpoint.names.length > 0 ? 'register' : 'unregister',
                { id: controlId, endpoint },
              ),
            )
          } catch (error) {
            reject(toWebextError('messaging.register', error))
          }
        }),
        deadlineMs,
      )
      unwrapWireReply(ack, controlId)
      this.syncedRevision = targetRevision
      if (endpoint.names.length === 0 && this.handlers.size === 0) {
        this.releasePort()
      }
    } catch (error) {
      if (this.connection === port) {
        this.connection = undefined
        this.removePortListeners?.()
        this.removePortListeners = undefined
        port.disconnect()
      }
      if (this.handlers.size === 0) {
        this.removeControlListener?.()
        this.removeControlListener = undefined
      }
      for (const callback of this.registrationObservers) {
        try {
          callback(error)
        } catch {
          /* Independent observers. */
        }
      }
      throw error
    } finally {
      this.pendingControls.delete(controlId)
    }
  }

  private releasePort(): void {
    const port = this.connection
    this.connection = undefined
    this.removePortListeners?.()
    this.removePortListeners = undefined
    this.removeControlListener?.()
    this.removeControlListener = undefined
    this.endpoint = undefined
    port?.disconnect()
  }

  async internalInstance(): Promise<string> {
    await this.ready()
    if (!this.endpoint) {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        '受信用のエンドポイントがありません',
      )
    }
    return this.instanceId
  }

  async dispatch(
    wireRequest: WireRequest,
    sender: MessageSender,
  ): Promise<WireReply> {
    try {
      if (wireRequest.deadline <= Date.now()) {
        throw createMessagingError('TIMEOUT', '要求の期限が切れました')
      }
      const entry = this.handlers.get(wireRequest.name)
      if (!entry) {
        throw createMessagingError(
          'NO_RECEIVER',
          'ハンドラーが登録されていません',
        )
      }

      const invokeHandler = async () => {
        try {
          return await entry.handler(wireRequest.data, sender, wireRequest)
        } catch (cause) {
          if (
            (this.pageProxy || wireRequest.name.startsWith('__webext_utils')) &&
            cause instanceof WebextError
          ) {
            throw cause
          }
          throw new WebextError(
            'HANDLER_ERROR',
            'messaging.handler',
            '受信ハンドラーで例外が発生しました',
            { cause },
          )
        }
      }

      const value = await withDeadline(
        invokeHandler(),
        wireRequest.deadline,
        this.pendingConnections,
        entry.pending,
      )
      if (wireRequest.mode !== 'send' && value !== undefined) {
        throw createMessagingError(
          'HANDLER_ERROR',
          '通知の受信ハンドラーは値を返せません',
        )
      }
      return createSuccessReply(wireRequest.id, value)
    } catch (error) {
      return createFailureReply(wireRequest.id, error)
    }
  }

  async send(options: HubSendOptions): Promise<unknown> {
    const internal = options.internal ?? false
    assertMessageName(options.name, internal)
    assertJsonValue(options.data, 'messaging.send', true)

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    assertTimeoutMs(timeoutMs)

    if (
      options.ignoreMissing !== undefined &&
      typeof options.ignoreMissing !== 'boolean'
    ) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'ignoreMissing には真偽値を指定してください',
      )
    }
    if (options.mode === 'all' && !options.target) {
      throw createMessagingError(
        'INVALID_ARGUMENT',
        'notifyAll() では target を明示してください',
      )
    }

    const resolvedTarget = parseMessageTarget(
      options.target ?? { context: 'background' },
    )
    const context = this.env.context.get()
    if (context.kind === 'unknown') {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'messaging の実行場所を特定できません',
      )
    }
    if (context.kind === 'content-script' && context.world === 'MAIN') {
      throw createMessagingError(
        'UNSUPPORTED_OPERATION',
        'MAIN world ではブリッジが必要です',
      )
    }

    const wireRequest: WireRequest = {
      ...createWireMessage('request'),
      type: 'request',
      id: crypto.randomUUID(),
      deadline: Date.now() + timeoutMs,
      name: options.name,
      target: resolvedTarget,
      mode: options.mode,
      ...(options.fromPage ? { page: true } : {}),
      ...(options.data === undefined ? {} : { data: options.data }),
    } as WireRequest

    const execute = async () => {
      if (this.handlers.size > 0) await this.ready(wireRequest.deadline)
      if (this.router) {
        return unwrapWireReply(
          await this.router.route(wireRequest, this.env.ownSender()),
          wireRequest.id,
        )
      }
      if (context.kind === 'background') {
        throw createMessagingError(
          'ROUTER_UNAVAILABLE',
          'Background のルーターが起動していません',
        )
      }

      const sendMessage = this.env.method('runtime', 'sendMessage')
      if (!sendMessage) {
        throw createMessagingError(
          'CONTEXT_UNAVAILABLE',
          'runtime.sendMessage を使えません',
        )
      }

      let rawReply: unknown
      try {
        rawReply = await sendMessage(wireRequest)
      } catch (cause) {
        if (isReceivingEndMissing(cause)) {
          throw createMessagingError(
            'ROUTER_UNAVAILABLE',
            'Background のルーターが待ち受けていません',
          )
        }
        throw toWebextError('runtime.sendMessage', cause)
      }
      if (rawReply === undefined) {
        throw createMessagingError(
          'ROUTER_UNAVAILABLE',
          'Background のルーターが待ち受けていません',
        )
      }
      return unwrapWireReply(rawReply, wireRequest.id)
    }

    const cancellations = options.cancellations ?? new Set()
    try {
      const value = await withDeadline(
        execute(),
        wireRequest.deadline,
        cancellations,
      )
      return options.ignoreMissing ? { delivered: true, value } : value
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
}

let sharedHub: MessageHub | undefined

/** この JavaScript 環境で共有される {@link MessageHub} を返します。 */
export function currentHub(): MessageHub {
  return (sharedHub ??= new MessageHub())
}
