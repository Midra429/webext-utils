import type { WebextError } from '../../internal/errors'
import type { PageEnvironment } from './wire'

import { asRecord } from '../../internal/browser'
import { toWebextError } from '../../internal/errors'
import {
  createMessagingError,
  createWireMessage,
  DEFAULT_TIMEOUT_MS,
  unwrapWireReply,
  withDeadline,
} from '../protocol'
import {
  decodePageMessage,
  encodePageMessage,
  getPageEventName,
  PAGE_PROTOCOL,
} from './wire'

export abstract class PagePeer {
  protected pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >()
  protected cancellations = new Set<(error: WebextError) => void>()
  protected session = ''
  protected epoch = 0
  protected stopped = false
  protected suspended = false
  protected listening = false

  constructor(
    protected channel: string,
    protected page: PageEnvironment,
    protected isolated: boolean,
  ) {}

  protected attach(): void {
    if (this.listening || this.stopped) return
    this.listening = true
    this.page.document.addEventListener(
      getPageEventName(this.channel, this.isolated),
      this.onReceive,
    )
    this.page.window.addEventListener('pagehide', this.onPageHide)
    this.page.window.addEventListener('pageshow', this.onPageShow)
  }

  private onReceive = (event: Event): void => {
    try {
      if (event.target !== this.page.document || this.suspended) return
      const record = decodePageMessage((event as CustomEvent<unknown>).detail)
      if (record.direction !== (this.isolated ? 'from-page' : 'to-page')) return
      if (record.type === 'reply') {
        if (record.session !== this.session) return
        this.pending.get(String(record.id))?.resolve(record)
        return
      }
      void this.handleMessage(record).catch(() => {})
    } catch {
      /* Uncorrelated malformed input is dropped without a response. */
    }
  }

  protected emit(
    type: string,
    id: string,
    extra: Record<string, unknown> = {},
  ): void {
    if (this.stopped || this.suspended) {
      throw createMessagingError('TRANSPORT_CLOSED', 'ブリッジは閉じています')
    }
    this.page.emit(
      getPageEventName(this.channel, !this.isolated),
      encodePageMessage({
        protocol: PAGE_PROTOCOL,
        version: 1,
        direction: this.isolated ? 'to-page' : 'from-page',
        type,
        id,
        session: this.session,
        ...extra,
      }),
    )
  }

  protected async exchange(
    type: string,
    extra: Record<string, unknown>,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cancellations = new Set<(error: WebextError) => void>(),
  ): Promise<unknown> {
    const id = crypto.randomUUID()
    try {
      return await withDeadline(
        new Promise<unknown>((resolve, reject) => {
          this.pending.set(id, { resolve, reject })
          try {
            this.emit(type, id, extra)
          } catch (error) {
            reject(toWebextError('messaging', error))
          }
        }),
        Date.now() + timeoutMs,
        this.cancellations,
        cancellations,
      )
    } finally {
      this.pending.delete(id)
    }
  }

  protected unwrapResult(value: unknown): unknown {
    const record = asRecord(value)
    if (
      !record ||
      typeof record.ok !== 'boolean' ||
      (record.ok && record.error !== undefined) ||
      (!record.ok && record.value !== undefined)
    ) {
      throw createMessagingError('VALIDATION_ERROR', 'ページの応答が不正です')
    }
    return unwrapWireReply(
      {
        ...createWireMessage('reply'),
        id: record.id,
        ok: record.ok,
        ...(record.ok
          ? record.value === undefined
            ? {}
            : { value: record.value }
          : { error: record.error }),
      },
      String(record.id),
    )
  }

  protected respond(id: string, value: unknown): void {
    this.emit('reply', id, {
      ok: true,
      ...(value === undefined ? {} : { value }),
    })
  }

  protected reject(id: string, error: unknown): void {
    const webextError = toWebextError('page bridge', error)
    this.emit('reply', id, {
      ok: false,
      error: {
        code: webextError.code,
        message: `ブリッジの要求が失敗しました（${webextError.code}）`,
      },
    })
  }

  protected reset(): void {
    this.epoch++
    for (const cancel of this.cancellations) {
      cancel(
        createMessagingError('TRANSPORT_CLOSED', 'ブリッジが切断されました'),
      )
    }
    this.cancellations.clear()
    this.pending.clear()
  }

  private onPageHide = (event: Event): void => {
    if (!(event as PageTransitionEvent).persisted) {
      this.dispose()
      return
    }
    this.suspend()
    this.suspended = true
    this.reset()
    this.page.document.removeEventListener(
      getPageEventName(this.channel, this.isolated),
      this.onReceive,
    )
  }

  private onPageShow = (event: Event): void => {
    if (
      !(event as PageTransitionEvent).persisted ||
      !this.suspended ||
      this.stopped
    ) {
      return
    }
    this.suspended = false
    this.page.document.addEventListener(
      getPageEventName(this.channel, this.isolated),
      this.onReceive,
    )
    this.resume()
  }

  protected abstract handleMessage(
    record: Record<string, unknown>,
  ): Promise<void>
  protected abstract suspend(): void
  protected abstract resume(): void

  dispose(): void {
    if (this.stopped) return
    this.suspend()
    this.stopped = true
    this.reset()
    this.page.document.removeEventListener(
      getPageEventName(this.channel, this.isolated),
      this.onReceive,
    )
    this.page.window.removeEventListener('pagehide', this.onPageHide)
    this.page.window.removeEventListener('pageshow', this.onPageShow)
    this.listening = false
  }
}
