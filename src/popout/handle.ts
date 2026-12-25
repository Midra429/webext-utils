import type { ReadyPopoutRecord } from './rpc'
import type {
  OriginalUiClose,
  PopoutHandle,
  PopoutOptions,
  PopoutTab,
} from './types'

import { asRecord, isValidId } from '../internal/browser'
import {
  assertPopoutId,
  callPopoutNative,
  convertPopoutError,
  failPopout,
} from './options'

export function createPopoutHandle(
  record: ReadyPopoutRecord,
  closeWindow: (windowId: number, token: string) => Promise<void>,
  originalUiClose: OriginalUiClose = { status: 'not-requested' },
): PopoutHandle {
  const requireAssociatedTabId = () => {
    if (record.associatedTabId === undefined) {
      failPopout(
        'CONTEXT_UNAVAILABLE',
        'popout に関連付けられたタブがありません',
      )
    }
    return record.associatedTabId
  }

  const getTab = async (): Promise<PopoutTab> => {
    const tab = asRecord(
      await callPopoutNative(['tabs', 'get'], requireAssociatedTabId()),
    )
    if (!tab || tab.id !== record.associatedTabId || !isValidId(tab.windowId)) {
      failPopout('NATIVE_ERROR', 'ブラウザから取得したタブが不正です')
    }
    return Object.freeze({ ...tab }) as unknown as PopoutTab
  }

  const handle: PopoutHandle = {
    windowId: record.windowId,
    source: record.source,
    page: record.page,
    ...(record.associatedTabId === undefined
      ? {}
      : { associatedTabId: record.associatedTabId }),
    ...(record.options.sourceTarget
      ? { sourceTarget: Object.freeze({ ...record.options.sourceTarget }) }
      : {}),
    ...(record.options.reuseKey === undefined
      ? {}
      : { reuseKey: record.options.reuseKey }),
    bounds: Object.freeze({ ...record.bounds }),
    options: Object.freeze({
      ...record.options,
      ...(record.options.sourceTarget
        ? { sourceTarget: Object.freeze({ ...record.options.sourceTarget }) }
        : {}),
    }) as Readonly<PopoutOptions>,
    originalUiClose: Object.freeze(originalUiClose),
    async close() {
      await closeWindow(record.windowId, record.token)
    },
    getTab,
    async tabExists() {
      if (record.associatedTabId === undefined) return false
      try {
        await getTab()
        return true
      } catch (error) {
        if (convertPopoutError(error).code === 'TAB_NOT_FOUND') return false
        throw error
      }
    },
    async activateTab() {
      const tab = await getTab()
      await callPopoutNative(['tabs', 'update'], tab.id, { active: true })
      // Resolve again after activation in case the tab moved concurrently.
      const latest = await getTab()
      await callPopoutNative(['windows', 'update'], latest.windowId, {
        focused: true,
      })
    },
    associatedTabTarget(value = {}) {
      const optionsRecord = asRecord(value)
      if (
        !optionsRecord ||
        Object.keys(optionsRecord).some(
          (key) => key !== 'world' && key !== 'frameId' && key !== 'documentId',
        ) ||
        (optionsRecord.world !== undefined &&
          optionsRecord.world !== 'MAIN' &&
          optionsRecord.world !== 'ISOLATED') ||
        (optionsRecord.documentId !== undefined &&
          (typeof optionsRecord.documentId !== 'string' ||
            !optionsRecord.documentId))
      ) {
        failPopout('INVALID_ARGUMENT', 'メッセージの宛先オプションが不正です')
      }
      if (optionsRecord.frameId !== undefined) {
        assertPopoutId(optionsRecord.frameId)
      }
      const tabId = requireAssociatedTabId()
      const world = optionsRecord.world ?? 'ISOLATED'
      if (optionsRecord.documentId === undefined) {
        return {
          context: 'content-script' as const,
          tabId,
          world,
          frameId: optionsRecord.frameId ?? 0,
        }
      }
      return {
        context: 'content-script' as const,
        tabId,
        world,
        documentId: optionsRecord.documentId,
        ...(optionsRecord.frameId === undefined
          ? {}
          : { frameId: optionsRecord.frameId }),
      }
    },
  }
  return Object.freeze(handle)
}
