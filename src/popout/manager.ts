import type { Unsubscribe } from '../internal/types'
import type { ReadyPopoutRecord, SavedPopoutRecord } from './rpc'
import type { PopoutBounds, PopoutOptions } from './types'

import { getContext } from '../context'
import { asRecord, getNativeMethod, isValidId } from '../internal/browser'
import {
  POPOUT_KEY_PREFIX,
  POPOUT_PARAM,
  POPOUT_TOKEN_PATTERN,
} from '../internal/constants'
import { WebextError } from '../internal/errors'
import { parsePopoutToken, stripPopoutParam } from '../internal/popout-record'
import { isExtensionUrl, parseUrl } from '../internal/url'
import { BrowserEnvironment } from '../messaging/environment'
import { currentHub } from '../messaging/hub'
import { getSidePanelPage } from '../side-panel/page'
import {
  assertPopoutId,
  callPopoutNative,
  convertPopoutError,
  failPopout,
  getPopoutRootUrl,
  normalizePopoutPage,
  parsePopoutOptions,
} from './options'
import { POPOUT_RPC_NAME, requestPopoutFromPage } from './rpc'

const storageKeyForToken = (token: string) => `${POPOUT_KEY_PREFIX}${token}`

function parseSavedRecord(
  value: unknown,
  storageKey: string,
): SavedPopoutRecord | undefined {
  const record = asRecord(value)
  if (
    !record ||
    record.version !== 1 ||
    typeof record.token !== 'string' ||
    !POPOUT_TOKEN_PATTERN.test(record.token) ||
    storageKey !== storageKeyForToken(record.token) ||
    (record.status !== 'pending' && record.status !== 'ready')
  ) {
    return undefined
  }
  try {
    const parsedOptions = parsePopoutOptions(record.options)
    if (
      record.page !== normalizePopoutPage(record.page) ||
      record.source !== parsedOptions.source ||
      parsedOptions.page !== record.page ||
      record.associatedTabId !== parsedOptions.associatedTabId ||
      !asRecord(record.bounds)
    ) {
      return undefined
    }
    if (
      record.status === 'ready' &&
      (!isValidId(record.windowId) || !isValidId(record.tabId))
    ) {
      return undefined
    }
    return record as unknown as SavedPopoutRecord
  } catch {
    return undefined
  }
}

function extractWindowBounds(
  windowInfo: Record<string, unknown>,
): PopoutBounds {
  return Object.fromEntries(
    (['width', 'height', 'left', 'top'] as const)
      .filter((key) => Number.isSafeInteger(windowInfo[key]))
      .map((key) => [key, windowInfo[key]]),
  )
}

/** Background is the only writer. One Web Lock covers recovery, reuse and events. */
export class PopoutManager {
  private started = false
  private records = new Map<string, SavedPopoutRecord>()
  private reconciled = false

  async locked<T>(work: () => Promise<T>): Promise<T> {
    const locks = globalThis.navigator?.locks
    if (!locks) {
      failPopout(
        'UNSUPPORTED_OPERATION',
        'popout の管理には Web Locks が必要です',
      )
    }
    return await locks.request(`${POPOUT_KEY_PREFIX}manager`, work)
  }

  private async writeRecord(record: SavedPopoutRecord): Promise<void> {
    await callPopoutNative(['storage', 'session', 'set'], {
      [storageKeyForToken(record.token)]: record,
    })
    this.records.set(record.token, record)
  }

  private async removeRecord(token: string): Promise<void> {
    await callPopoutNative(
      ['storage', 'session', 'remove'],
      storageKeyForToken(token),
    )
    this.records.delete(token)
  }

  async reconcile(attempt = 0): Promise<ReadyPopoutRecord[]> {
    const entries = asRecord(
      await callPopoutNative(['storage', 'session', 'get'], null),
    )
    if (!entries) {
      failPopout('NATIVE_ERROR', 'ブラウザから取得した状態が不正です')
    }

    this.records.clear()
    for (const [storageKey, value] of Object.entries(entries)) {
      if (!storageKey.startsWith(POPOUT_KEY_PREFIX)) continue
      const record = parseSavedRecord(value, storageKey)
      if (record) this.records.set(record.token, record)
      else await callPopoutNative(['storage', 'session', 'remove'], storageKey)
    }

    const windows = await callPopoutNative(['windows', 'getAll'], {
      populate: true,
    })
    if (!Array.isArray(windows)) {
      failPopout('NATIVE_ERROR', 'ブラウザから取得した状態が不正です')
    }

    const liveWindows = windows
      .map(asRecord)
      .filter((win): win is Record<string, unknown> => Boolean(win))
    const readyRecords: ReadyPopoutRecord[] = []

    for (const record of this.records.values()) {
      const matches: {
        window: Record<string, unknown>
        tab: Record<string, unknown>
      }[] = []

      for (const win of liveWindows) {
        if (
          win.type !== 'popup' ||
          !isValidId(win.id) ||
          !Array.isArray(win.tabs)
        ) {
          continue
        }
        for (const item of win.tabs) {
          const tab = asRecord(item)
          const url = parseUrl(tab?.url)
          if (
            tab &&
            isValidId(tab.id) &&
            tab.windowId === win.id &&
            url &&
            isExtensionUrl(url, getPopoutRootUrl()) &&
            parsePopoutToken(url) === record.token &&
            stripPopoutParam(url) === record.page
          ) {
            matches.push({ window: win, tab })
          }
        }
      }

      // Firefox may return a newly created popup before its initial navigation
      // leaves about:blank. A loading placeholder is not proof of navigation away.
      if (
        matches.length === 0 &&
        liveWindows.some(
          (win) =>
            win.type === 'popup' &&
            (record.status === 'pending' || win.id === record.windowId) &&
            Array.isArray(win.tabs) &&
            win.tabs.some((item) => {
              const tab = asRecord(item)
              return (
                tab &&
                (record.status === 'pending' || tab.id === record.tabId) &&
                tab.status === 'loading' &&
                (tab.url === 'about:blank' ||
                  tab.url === '' ||
                  tab.url === undefined)
              )
            }),
        )
      ) {
        if (attempt >= 40) {
          failPopout(
            'CONTEXT_UNAVAILABLE',
            'popout の最初の読み込みがまだ完了していません',
          )
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
        return await this.reconcile(attempt + 1)
      }

      if (record.status === 'pending') {
        if (matches.length > 1) {
          failPopout(
            'INVALID_ARGUMENT',
            '作成中の popout に一致するウィンドウが複数あります',
          )
        }
        const match = matches[0]
        if (!match) {
          await this.removeRecord(record.token)
          continue
        }
        const ready: ReadyPopoutRecord = {
          ...record,
          status: 'ready',
          windowId: match.window.id as number,
          tabId: match.tab.id as number,
          bounds: extractWindowBounds(match.window),
        }
        await this.writeRecord(ready)
        readyRecords.push(ready)
      } else {
        const match = matches.find(
          (candidate) =>
            candidate.window.id === record.windowId &&
            candidate.tab.id === record.tabId,
        )
        if (
          !match ||
          record.windowId === undefined ||
          record.tabId === undefined
        ) {
          await this.removeRecord(record.token)
          continue
        }
        readyRecords.push({
          ...record,
          status: 'ready',
          windowId: record.windowId,
          tabId: record.tabId,
          bounds: extractWindowBounds(match.window),
        })
      }
    }

    this.reconciled = true
    return readyRecords
  }

  /** Resolves the page of the source UI. The same steps run in every browser. */
  private async resolveSourcePage(
    opts: PopoutOptions,
  ): Promise<PopoutOptions & { page: string }> {
    if (opts.page !== undefined) {
      return { ...opts, page: normalizePopoutPage(opts.page) }
    }
    if (opts.source === 'side-panel') {
      return {
        ...opts,
        page: normalizePopoutPage(await getSidePanelPage()),
      }
    }

    let sourceTarget = opts.sourceTarget
    if (sourceTarget?.windowId !== undefined) {
      const tabs = await callPopoutNative(['tabs', 'query'], {
        active: true,
        windowId: sourceTarget.windowId,
      })
      const activeTab =
        Array.isArray(tabs) && tabs.length === 1 ? asRecord(tabs[0]) : undefined
      if (!isValidId(activeTab?.id)) {
        failPopout(
          'CONTEXT_UNAVAILABLE',
          '元のウィンドウにアクティブなタブがありません。page を指定してください',
        )
      }
      sourceTarget = { tabId: activeTab.id }
    }

    const popupPath = getNativeMethod('action', 'getPopup')
      ? await callPopoutNative(['action', 'getPopup'], sourceTarget ?? {})
      : asRecord(
          asRecord(await callPopoutNative(['runtime', 'getManifest']))?.action,
        )?.default_popup
    if (popupPath === undefined || popupPath === '') {
      failPopout(
        'CONTEXT_UNAVAILABLE',
        'popup のページを特定できません。page を明示してください',
      )
    }

    return {
      ...opts,
      ...(sourceTarget ? { sourceTarget } : {}),
      page: normalizePopoutPage(popupPath),
    }
  }

  async open(value: unknown): Promise<ReadyPopoutRecord> {
    const parsedOptions = parsePopoutOptions(value)
    return await this.locked(async () => {
      const resolved = await this.resolveSourcePage(parsedOptions)
      const records = await this.reconcile()

      if (resolved.reuseKey !== undefined) {
        const matching = records.filter(
          (record) => record.options.reuseKey === resolved.reuseKey,
        )
        if (matching.length > 1) {
          failPopout('INVALID_ARGUMENT', '同じ reuseKey の記録が重複しています')
        }
        const existing = matching[0]
        if (existing) {
          if (
            existing.source !== resolved.source ||
            existing.page !== resolved.page ||
            existing.associatedTabId !== resolved.associatedTabId
          ) {
            failPopout(
              'INVALID_ARGUMENT',
              '同じ reuseKey に異なる設定が指定されました',
            )
          }
          await callPopoutNative(['windows', 'update'], existing.windowId, {
            focused: true,
          })
          return existing
        }
      }

      // Preflight before the first persistent mutation.
      for (const path of [
        ['windows', 'create'],
        ['windows', 'remove'],
        ['storage', 'session', 'set'],
        ['storage', 'session', 'remove'],
      ]) {
        if (!getNativeMethod(...path)) {
          failPopout('UNSUPPORTED_OPERATION', `${path.join('.')} がありません`)
        }
      }

      const token = crypto.randomUUID()
      const requestedBounds = {
        width: resolved.width ?? 480,
        height: resolved.height ?? 720,
        ...(resolved.left === undefined ? {} : { left: resolved.left }),
        ...(resolved.top === undefined ? {} : { top: resolved.top }),
      }

      const pendingRecord: SavedPopoutRecord = {
        version: 1,
        status: 'pending',
        token,
        source: resolved.source,
        page: resolved.page,
        options: resolved,
        bounds: requestedBounds,
        ...(resolved.associatedTabId === undefined
          ? {}
          : { associatedTabId: resolved.associatedTabId }),
      }
      await this.writeRecord(pendingRecord)

      const targetUrl = new URL(pendingRecord.page)
      targetUrl.searchParams.set(POPOUT_PARAM, token)

      let createdWindow: Record<string, unknown> | undefined
      try {
        createdWindow = asRecord(
          await callPopoutNative(['windows', 'create'], {
            type: 'popup',
            url: targetUrl.href,
            ...requestedBounds,
            focused: resolved.focused ?? true,
          }),
        )
        if (!isValidId(createdWindow?.id)) {
          failPopout('NATIVE_ERROR', '作成したウィンドウの ID を取得できません')
        }

        const tabs = Array.isArray(createdWindow.tabs)
          ? createdWindow.tabs
          : await callPopoutNative(['tabs', 'query'], {
              windowId: createdWindow.id,
            })
        const createdTab =
          Array.isArray(tabs) && tabs.length === 1
            ? asRecord(tabs[0])
            : undefined
        if (!isValidId(createdTab?.id)) {
          failPopout(
            'NATIVE_ERROR',
            '作成したウィンドウのタブを 1 つに特定できません',
          )
        }

        const readyRecord: ReadyPopoutRecord = {
          ...pendingRecord,
          status: 'ready',
          windowId: createdWindow.id,
          tabId: createdTab.id,
          bounds: extractWindowBounds(createdWindow),
        }
        await this.writeRecord(readyRecord)
        return readyRecord
      } catch (cause) {
        try {
          if (isValidId(createdWindow?.id)) {
            await callPopoutNative(['windows', 'remove'], createdWindow.id)
          }
          await this.removeRecord(token)
        } catch (compensation) {
          throw new WebextError(
            'NATIVE_ERROR',
            'popout.open',
            '作成に失敗し、その後始末にも失敗しました',
            {
              cause,
              details: {
                windowId: createdWindow?.id,
                compensation: convertPopoutError(compensation),
              },
            },
          )
        }
        throw convertPopoutError(cause)
      }
    })
  }

  async get(windowId: number): Promise<ReadyPopoutRecord | undefined> {
    assertPopoutId(windowId)
    return await this.locked(async () =>
      (await this.reconcile()).find((record) => record.windowId === windowId),
    )
  }

  async close(windowId: number, token?: string): Promise<void> {
    assertPopoutId(windowId)
    await this.locked(async () => {
      const record = (await this.reconcile()).find(
        (candidate) =>
          candidate.windowId === windowId &&
          (token === undefined || candidate.token === token),
      )
      if (!record) return
      try {
        await callPopoutNative(['windows', 'remove'], windowId)
      } catch (error) {
        if (convertPopoutError(error).code !== 'WINDOW_NOT_FOUND') throw error
      }
      await this.removeRecord(record.token)
    })
  }

  async handleRequest(
    operation: string,
    value: unknown,
  ): Promise<ReadyPopoutRecord | undefined> {
    if (operation === 'open') return await this.open(value)
    const record = asRecord(value)
    assertPopoutId(record?.windowId)
    if (operation === 'get') return await this.get(record.windowId)
    if (operation === 'close') {
      await this.close(
        record.windowId,
        typeof record.token === 'string' ? record.token : undefined,
      )
      return undefined
    }
    return failPopout('INVALID_ARGUMENT', '不明な popout の操作です')
  }

  startBackground(): Unsubscribe {
    if (getContext().kind !== 'background') {
      failPopout(
        'CONTEXT_UNAVAILABLE',
        'popout の管理は Background で登録してください',
      )
    }
    if (this.started) {
      failPopout(
        'INVALID_ARGUMENT',
        'popout の Background はすでに登録されています',
      )
    }

    const cleanups: Unsubscribe[] = []
    try {
      cleanups.push(currentHub().ensureBackgroundRouter())
      cleanups.push(
        currentHub().on(
          {},
          POPOUT_RPC_NAME,
          async (value, sender) => {
            const url = parseUrl(sender.url)
            if (sender.id !== new BrowserEnvironment().value('runtime', 'id')) {
              failPopout('ACCESS_DENIED', '送信元が他の拡張機能です')
            }
            if (
              sender.trust !== 'extension' ||
              sender.context !== 'extension-page' ||
              !url ||
              !isExtensionUrl(url, getPopoutRootUrl())
            ) {
              failPopout(
                'ACCESS_DENIED',
                'popout の RPC は拡張機能のページからのみ使えます',
              )
            }
            const payload = asRecord(value)
            if (
              !payload ||
              typeof payload.operation !== 'string' ||
              Object.keys(payload).some(
                (key) => key !== 'operation' && key !== 'value',
              )
            ) {
              failPopout('INVALID_ARGUMENT', 'popout の要求が不正です')
            }

            try {
              const result = await this.handleRequest(
                payload.operation,
                payload.value,
              )
              return {
                ok: true,
                ...(result === undefined ? {} : { value: result }),
              }
            } catch (cause) {
              const error = convertPopoutError(cause)
              const summarize = (item: unknown) => {
                const converted = convertPopoutError(item)
                return { code: converted.code, message: converted.message }
              }
              return {
                ok: false,
                error: {
                  code: error.code,
                  message: error.message,
                  ...(error.cause === undefined
                    ? {}
                    : { cause: summarize(error.cause) }),
                  ...(error.details === undefined
                    ? {}
                    : {
                        details: {
                          ...(isValidId(error.details.windowId)
                            ? { windowId: error.details.windowId }
                            : {}),
                          ...(error.details.compensation === undefined
                            ? {}
                            : {
                                compensation: summarize(
                                  error.details.compensation,
                                ),
                              }),
                        },
                      }),
                },
              }
            }
          },
          true,
        ),
      )

      let queued = false
      let dirty = false
      let active = true
      cleanups.push(() => {
        active = false
      })

      const scheduleReconcile = () => {
        dirty = true
        if (queued) return
        queued = true
        void (async () => {
          try {
            while (dirty && active) {
              dirty = false
              await this.locked(async () => {
                if (active) await this.reconcile()
              })
            }
          } catch {
            /* Retried on next read; never discard state after native failure. */
          } finally {
            queued = false
          }
        })()
      }

      const isRelevant = (id: unknown, isWindow = false) =>
        !this.reconciled ||
        [...this.records.values()].some(
          (record) =>
            record.status === 'pending' ||
            (isWindow ? record.windowId : record.tabId) === id,
        )

      const nativeListeners: [string[], (...args: unknown[]) => void][] = [
        [
          ['windows', 'onRemoved'],
          (windowId) => {
            if (isRelevant(windowId, true)) scheduleReconcile()
          },
        ],
        [
          ['tabs', 'onRemoved'],
          (tabId) => {
            if (isRelevant(tabId)) scheduleReconcile()
          },
        ],
        [
          ['tabs', 'onUpdated'],
          (tabId, changeInfo) => {
            const info = asRecord(changeInfo)
            if (
              info &&
              (info.url !== undefined || info.status !== undefined) &&
              isRelevant(tabId)
            ) {
              scheduleReconcile()
            }
          },
        ],
        [
          ['tabs', 'onAttached'],
          (tabId) => {
            if (isRelevant(tabId)) scheduleReconcile()
          },
        ],
      ]

      for (const [path, listener] of nativeListeners) {
        const add = getNativeMethod(...path, 'addListener')
        const remove = getNativeMethod(...path, 'removeListener')
        if (!add || !remove) {
          failPopout('UNSUPPORTED_OPERATION', `${path.join('.')} がありません`)
        }
        add(listener)
        cleanups.push(() => {
          remove(listener)
        })
      }

      this.started = true
      scheduleReconcile()
    } catch (cause) {
      for (const stop of cleanups.reverse()) stop()
      throw convertPopoutError(cause)
    }

    let stopActive = true
    return () => {
      if (!stopActive) return
      stopActive = false
      if (!this.started) return
      this.started = false
      for (const stop of cleanups.reverse()) stop()
    }
  }
}

let sharedManager: PopoutManager | undefined

export function currentPopoutManager(): PopoutManager {
  return (sharedManager ??= new PopoutManager())
}

export async function requestPopout(
  operation: string,
  value: unknown,
): Promise<ReadyPopoutRecord | undefined> {
  if (getContext().kind === 'background') {
    return await currentPopoutManager().handleRequest(operation, value)
  }
  return await requestPopoutFromPage(operation, value)
}
