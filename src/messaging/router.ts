import type { NativePort } from '../internal/browser'
import type { WebextError } from '../internal/errors'
import type { BrowserEnvironment } from './environment'
import type { EndpointRecord, WireReply, WireRequest } from './protocol'
import type { MessageSender } from './types'

import { asRecord, isValidId, observeNativePort } from '../internal/browser'
import { ENDPOINT_CONTEXT_KINDS } from '../internal/constants'
import { toWebextError } from '../internal/errors'
import {
  assertNativePort,
  createFailureReply,
  createMessagingError,
  createSuccessReply,
  createWireMessage,
  isReceivingEndMissing,
  matchesTarget,
  parseEnvelope,
  parseWireRequest,
  PORT_NAME,
  PROTOCOL,
  RECORD_PREFIX,
  unwrapWireReply,
  withDeadline,
} from './protocol'

const ENDPOINT_CONTEXT_SET: ReadonlySet<string> = new Set(
  ENDPOINT_CONTEXT_KINDS,
)

interface ConnectedEndpoint {
  endpoint: EndpointRecord
  port: NativePort
}

interface PendingDelivery {
  port: NativePort
  resolve(value: unknown): void
  reject(error: unknown): void
}

export class Router {
  private endpoints = new Map<string, ConnectedEndpoint>()
  private pendingDeliveries = new Map<string, PendingDelivery>()
  private ports = new Set<NativePort>()
  private cleanups = new Set<() => void>()
  private activeTasks = new Set<(error: WebextError) => void>()
  private stopped = false
  // Serializes read/modify/remove with registration and candidate verification.
  private storageQueue: Promise<unknown> = Promise.resolve()
  private restored: Promise<void> | undefined

  constructor(
    private env: BrowserEnvironment,
    private dispatch: (
      request: WireRequest,
      sender: MessageSender,
    ) => Promise<WireReply>,
    private onDisconnected: (sender: MessageSender) => void = () => {},
  ) {}

  start(): void {
    this.cleanups.add(
      this.env.listen(
        ['runtime', 'onMessage'],
        (value, nativeSender, respond) => {
          const record = asRecord(value)
          if (record?.protocol !== PROTOCOL || record.type !== 'request') {
            return
          }
          if (typeof respond !== 'function') return
          const sendResponse = respond as (reply: unknown) => void

          void (async () => {
            let requestId = typeof record.id === 'string' ? record.id : ''
            try {
              const wireRequest = parseWireRequest(value)
              requestId = wireRequest.id
              const sender = this.env.sender(nativeSender)
              sendResponse(await this.route(wireRequest, sender))
            } catch (error) {
              sendResponse(createFailureReply(requestId, error))
            }
          })()
          return true
        },
      ),
    )

    this.cleanups.add(
      this.env.listen(['runtime', 'onConnect'], (value) => {
        if (asRecord(value)?.name !== PORT_NAME) return
        const port = assertNativePort(value)
        try {
          this.env.sender(port.sender)
        } catch {
          port.disconnect()
          return
        }

        this.ports.add(port)
        const cleanup = observeNativePort(
          port,
          (message) => {
            void this.handlePortMessage(port, message)
          },
          () => {
            // Reading lastError consumes Chrome's disconnect diagnostic.
            this.env.value('runtime', 'lastError')
            this.restored = undefined
            cleanup()
            this.cleanups.delete(cleanup)
            this.ports.delete(port)
            for (const [id, connected] of this.endpoints) {
              if (connected.port === port) this.endpoints.delete(id)
            }
            for (const [id, pending] of this.pendingDeliveries) {
              if (pending.port === port) {
                pending.reject(
                  createMessagingError(
                    'TRANSPORT_CLOSED',
                    '受信側との接続が切れました',
                  ),
                )
                this.pendingDeliveries.delete(id)
              }
            }
            this.onDisconnected(this.env.sender(port.sender))
          },
        )
        this.cleanups.add(cleanup)
      }),
    )
  }

  private serializeStorage<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.storageQueue
    const task = (async () => {
      try {
        await previous
      } catch {
        /* The failed caller owns its error. */
      }
      return await work()
    })()
    this.storageQueue = task.catch(() => {})
    return task
  }

  private async handlePortMessage(
    port: NativePort,
    value: unknown,
  ): Promise<void> {
    const rawId = asRecord(value)?.id
    const messageId = typeof rawId === 'string' ? rawId : ''
    try {
      const record = parseEnvelope(value)
      if (!record || !messageId) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          'Port のメッセージ形式が不正です',
        )
      }

      if (record.type === 'reply') {
        const pending = this.pendingDeliveries.get(messageId)
        if (pending?.port === port) {
          this.pendingDeliveries.delete(messageId)
          pending.resolve(record)
        }
        return
      }

      if (record.type !== 'register' && record.type !== 'unregister') {
        throw createMessagingError(
          'VALIDATION_ERROR',
          '不明な Port コマンドです',
        )
      }

      const claimed = asRecord(record.endpoint)
      if (
        !claimed ||
        typeof claimed.instanceId !== 'string' ||
        claimed.instanceId.length === 0 ||
        claimed.instanceId.length > 128 ||
        !isValidId(claimed.generation) ||
        !Array.isArray(claimed.names) ||
        claimed.names.length > 1024 ||
        !claimed.names.every(
          (name) =>
            typeof name === 'string' && name.length > 0 && name.length <= 256,
        )
      ) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          'エンドポイントの登録内容が不正です',
        )
      }

      const sender = this.env.sender(port.sender)
      // Role labels describe views; only native metadata confers identity.
      const context = claimed.context
      if (!ENDPOINT_CONTEXT_SET.has(String(context))) {
        throw createMessagingError(
          'VALIDATION_ERROR',
          'エンドポイントの実行場所が不正です',
        )
      }

      const endpoint: EndpointRecord = {
        instanceId: claimed.instanceId,
        generation: claimed.generation,
        names: claimed.names as string[],
        context: context as EndpointRecord['context'],
      }

      const extensionRoot = this.env.method('runtime', 'getURL')?.('')
      const isView =
        typeof extensionRoot === 'string' &&
        typeof sender.url === 'string' &&
        sender.url.startsWith(extensionRoot)
      if (
        (context === 'content-script' && isView) ||
        (context !== 'content-script' && !isView)
      ) {
        throw createMessagingError(
          'ACCESS_DENIED',
          'エンドポイントの実行場所がブラウザの送信元情報と一致しません',
        )
      }

      for (const field of [
        'tabId',
        'frameId',
        'windowId',
        'documentId',
      ] as const) {
        const fieldValue = sender[field]
        if (fieldValue !== undefined) {
          Object.assign(endpoint, { [field]: fieldValue })
        }
      }

      if (isView && sender.documentId) {
        const getContexts = this.env.method('runtime', 'getContexts')
        if (getContexts) {
          const contexts = await getContexts({
            documentIds: [sender.documentId],
          })
          const matched = Array.isArray(contexts)
            ? contexts
                .map(asRecord)
                .filter((item) => item?.documentId === sender.documentId)
            : []
          if (matched.length === 1) {
            for (const field of ['tabId', 'frameId', 'windowId'] as const) {
              const fieldValue = matched[0]?.[field]
              if (isValidId(fieldValue)) {
                Object.assign(endpoint, { [field]: fieldValue })
              }
            }
          }
        }
      }

      if (context === 'content-script') {
        if (
          !isValidId(endpoint.tabId) ||
          !isValidId(endpoint.frameId) ||
          (claimed.world !== 'ISOLATED' && claimed.world !== 'MAIN')
        ) {
          throw createMessagingError(
            'ACCESS_DENIED',
            'Content Script のエンドポイントにブラウザの送信元情報がありません',
          )
        }
        endpoint.world = claimed.world
      }

      if (record.type === 'register' && endpoint.names.length > 0) {
        await this.refreshEndpointWindow(endpoint)
      }

      const existing = this.endpoints.get(endpoint.instanceId)
      if (existing && existing.port !== port) {
        throw createMessagingError(
          'ACCESS_DENIED',
          'エンドポイントの ID が重複しています',
        )
      }

      await this.serializeStorage(async () => {
        const current = this.endpoints.get(endpoint.instanceId)
        if (
          current &&
          (current.port !== port ||
            current.endpoint.generation >= endpoint.generation)
        ) {
          throw createMessagingError(
            'VALIDATION_ERROR',
            'エンドポイントの登録が古い世代のものです',
          )
        }

        const storageKey = `${RECORD_PREFIX}${endpoint.instanceId}`
        if (record.type === 'unregister' || endpoint.names.length === 0) {
          await this.env.call(['storage', 'session', 'remove'], storageKey)
          if (this.endpoints.get(endpoint.instanceId)?.port === port) {
            this.endpoints.delete(endpoint.instanceId)
          }
        } else {
          await this.env.call(['storage', 'session', 'set'], {
            [storageKey]: endpoint,
          })
          if (this.ports.has(port) && !this.stopped) {
            this.endpoints.set(endpoint.instanceId, { endpoint, port })
          }
        }
      })

      port.postMessage(createSuccessReply(messageId, undefined))
    } catch (error) {
      try {
        port.postMessage(createFailureReply(messageId, error))
      } catch {
        /* Disconnected: sender observes transport error. */
      }
    }
  }

  private async refreshEndpointWindow(endpoint: EndpointRecord): Promise<void> {
    if (endpoint.tabId === undefined) return
    const getTab = this.env.method('tabs', 'get')
    if (!getTab) {
      throw createMessagingError('CONTEXT_UNAVAILABLE', 'tabs.get を使えません')
    }
    const tab = asRecord(await getTab(endpoint.tabId))
    if (!isValidId(tab?.windowId)) {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        'タブがウィンドウに属していません',
      )
    }
    endpoint.windowId = tab.windowId
  }

  private async ensureRestored(deadlineMs: number): Promise<void> {
    if (!this.restored) {
      this.restored = this.restoreSavedEndpoints(deadlineMs)
      // Permit explicit retry after a failed verification, without hiding it.
      void this.restored.catch(() => {
        this.restored = undefined
      })
    }
    await withDeadline(this.restored, deadlineMs, this.activeTasks)
  }

  private async restoreSavedEndpoints(deadlineMs: number): Promise<void> {
    // Background-only messaging works without storage permission.
    if (!this.env.method('storage', 'session', 'get')) {
      throw createMessagingError(
        'PERMISSION_DENIED',
        'Background 以外との送受信には storage.session が必要です',
      )
    }

    const records = await this.serializeStorage(() =>
      this.env.call(['storage', 'session', 'get'], null),
    )
    const candidates = Object.entries(asRecord(records) ?? {}).filter(([key]) =>
      key.startsWith(RECORD_PREFIX),
    )

    await Promise.all(
      candidates.map(async ([storageKey, value]) => {
        const saved = asRecord(value)
        if (
          !saved ||
          typeof saved.instanceId !== 'string' ||
          storageKey !== `${RECORD_PREFIX}${saved.instanceId}` ||
          !Array.isArray(saved.names) ||
          !isValidId(saved.generation) ||
          !ENDPOINT_CONTEXT_SET.has(String(saved.context)) ||
          (['tabId', 'frameId', 'windowId'] as const).some(
            (field) => saved[field] !== undefined && !isValidId(saved[field]),
          ) ||
          (saved.documentId !== undefined &&
            typeof saved.documentId !== 'string') ||
          !saved.names.every((name) => typeof name === 'string')
        ) {
          throw createMessagingError(
            'VALIDATION_ERROR',
            '保存済みのエンドポイントが不正です',
          )
        }

        if (this.endpoints.has(saved.instanceId)) return

        const controlId = crypto.randomUUID()
        const control = createWireMessage('reconnect', {
          id: controlId,
          instanceId: saved.instanceId,
          deadline: deadlineMs,
        })

        let ack: unknown
        try {
          const sendMethod =
            saved.context === 'content-script'
              ? this.env.method('tabs', 'sendMessage')
              : this.env.method('runtime', 'sendMessage')
          if (!sendMethod) {
            throw createMessagingError(
              'CONTEXT_UNAVAILABLE',
              '再接続に使う通信手段がありません',
            )
          }
          if (
            saved.context === 'content-script' &&
            (!isValidId(saved.tabId) || !isValidId(saved.frameId))
          ) {
            throw createMessagingError(
              'VALIDATION_ERROR',
              '保存済みの Content Script の識別情報が不正です',
            )
          }
          const sendOptions =
            typeof saved.documentId === 'string'
              ? { documentId: saved.documentId }
              : { frameId: saved.frameId }
          ack = await withDeadline(
            Promise.resolve(
              saved.context === 'content-script'
                ? sendMethod(saved.tabId, control, sendOptions)
                : sendMethod(control),
            ),
            deadlineMs,
            this.activeTasks,
          )
        } catch (error) {
          const tabIsGone =
            saved.context === 'content-script' &&
            typeof saved.tabId === 'number' &&
            error instanceof Error &&
            (error.message === `No tab with id: ${saved.tabId}.` ||
              error.message === `Invalid tab ID: ${saved.tabId}`)
          if (!isReceivingEndMissing(error) && !tabIsGone) {
            throw toWebextError('messaging.reconnect', error)
          }
        }

        if (ack === undefined) {
          await this.serializeStorage(async () => {
            // A concurrent fresh registration must survive stale-candidate cleanup.
            if (!this.endpoints.has(String(saved.instanceId))) {
              await this.env.call(['storage', 'session', 'remove'], storageKey)
            }
          })
          return
        }

        unwrapWireReply(ack, controlId)
        if (!this.endpoints.has(saved.instanceId)) {
          throw createMessagingError(
            'TRANSPORT_CLOSED',
            '再接続の確認後に登録が見つかりません',
          )
        }
      }),
    )
  }

  async route(
    wireRequest: WireRequest,
    sender: MessageSender,
  ): Promise<WireReply> {
    try {
      if (wireRequest.page && sender.context !== 'content-script') {
        throw createMessagingError(
          'ACCESS_DENIED',
          'ページからの中継には Content Script の送信元情報が必要です',
        )
      }

      const effectiveSender: MessageSender = {
        ...sender,
        trust: wireRequest.page ? 'page' : 'extension',
      }
      if (
        effectiveSender.trust === 'page' &&
        wireRequest.name.startsWith('__webext_utils')
      ) {
        throw createMessagingError(
          'ACCESS_DENIED',
          'ページから内部サービスは呼び出せません',
        )
      }
      if (this.stopped) {
        throw createMessagingError(
          'ROUTER_UNAVAILABLE',
          'ルーターは停止しています',
        )
      }
      if (wireRequest.deadline <= Date.now()) {
        throw createMessagingError('TIMEOUT', '要求の期限が切れました')
      }

      if (wireRequest.target.context === 'background') {
        const response = await withDeadline(
          this.dispatch(wireRequest, effectiveSender),
          wireRequest.deadline,
          this.activeTasks,
        )
        if (wireRequest.mode !== 'all') return response
        if (!response.ok && response.error.code === 'NO_RECEIVER') {
          return response
        }
        return createSuccessReply(wireRequest.id, {
          results: [
            response.ok
              ? { instanceId: 'background', delivered: true }
              : {
                  instanceId: 'background',
                  delivered: false,
                  error: response.error,
                },
          ],
        })
      }

      await this.ensureRestored(wireRequest.deadline)

      if (wireRequest.target.windowId !== undefined) {
        // Port.sender is a snapshot. Recheck before matching even candidates
        // whose saved window does not match (including after SW restoration).
        await withDeadline(
          this.serializeStorage(async () => {
            for (const connected of this.endpoints.values()) {
              if (!connected.endpoint.names.includes(wireRequest.name)) continue
              await this.refreshEndpointWindow(connected.endpoint)
              await this.env.call(['storage', 'session', 'set'], {
                [`${RECORD_PREFIX}${connected.endpoint.instanceId}`]:
                  connected.endpoint,
              })
            }
          }),
          wireRequest.deadline,
          this.activeTasks,
        )
      }

      const matched = [...this.endpoints.values()].filter(
        (connected) =>
          connected.endpoint.names.includes(wireRequest.name) &&
          matchesTarget(
            connected.endpoint,
            wireRequest.target,
            wireRequest.mode === 'all',
          ),
      )
      if (matched.length === 0) {
        throw createMessagingError(
          'NO_RECEIVER',
          '宛先に一致する受信ハンドラーがありません',
        )
      }
      if (wireRequest.mode !== 'all' && matched.length !== 1) {
        throw createMessagingError(
          'AMBIGUOUS_TARGET',
          '宛先に複数の受信ハンドラーが一致しました',
        )
      }

      if (wireRequest.mode === 'all') {
        const results = await Promise.all(
          matched.map(async (connected) => {
            try {
              unwrapWireReply(
                await this.deliverToEndpoint(
                  connected,
                  wireRequest,
                  effectiveSender,
                ),
                wireRequest.id,
              )
              return {
                instanceId: connected.endpoint.instanceId,
                delivered: true,
              }
            } catch (error) {
              const webextError = toWebextError('messaging', error)
              return {
                instanceId: connected.endpoint.instanceId,
                delivered: false,
                error: {
                  code: webextError.code,
                  message: webextError.message,
                },
              }
            }
          }),
        )
        return createSuccessReply(wireRequest.id, { results })
      }

      const [endpoint] = matched
      if (!endpoint) {
        return createFailureReply(
          wireRequest.id,
          createMessagingError('NO_RECEIVER', '受信側が見つかりません'),
        )
      }
      return await this.deliverToEndpoint(
        endpoint,
        wireRequest,
        effectiveSender,
      )
    } catch (error) {
      return createFailureReply(wireRequest.id, error)
    }
  }

  private async deliverToEndpoint(
    connected: ConnectedEndpoint,
    wireRequest: WireRequest,
    sender: MessageSender,
  ): Promise<WireReply> {
    const deliveryId = crypto.randomUUID()
    try {
      const result = await withDeadline(
        new Promise<unknown>((resolve, reject) => {
          this.pendingDeliveries.set(deliveryId, {
            port: connected.port,
            resolve,
            reject,
          })
          try {
            connected.port.postMessage(
              createWireMessage('deliver', {
                id: deliveryId,
                instanceId: connected.endpoint.instanceId,
                request: wireRequest,
                sender,
              }),
            )
          } catch (cause) {
            reject(createMessagingError('TRANSPORT_CLOSED', String(cause)))
          }
        }),
        wireRequest.deadline,
        this.activeTasks,
      )
      return createSuccessReply(
        wireRequest.id,
        unwrapWireReply(result, deliveryId),
      )
    } catch (error) {
      return createFailureReply(wireRequest.id, error)
    } finally {
      this.pendingDeliveries.delete(deliveryId)
    }
  }

  stop(): void {
    this.stopped = true
    for (const cancel of this.activeTasks) {
      cancel(createMessagingError('TRANSPORT_CLOSED', 'ルーターが停止しました'))
    }
    for (const pending of this.pendingDeliveries.values()) {
      pending.reject(
        createMessagingError('TRANSPORT_CLOSED', 'ルーターが停止しました'),
      )
    }
    this.pendingDeliveries.clear()
    for (const cleanup of this.cleanups) cleanup()
    this.cleanups.clear()
    for (const port of this.ports) port.disconnect()
    this.ports.clear()
    this.endpoints.clear()
  }
}
