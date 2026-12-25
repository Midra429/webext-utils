import type {
  BackgroundTarget,
  ContentScriptTarget,
  ContentScriptTargetOptions,
  ViewTarget,
  ViewTargetContext,
  ViewTargetOptions,
} from './types'

function buildViewTarget(
  context: ViewTargetContext,
  options?: ViewTargetOptions,
): ViewTarget {
  return {
    context,
    ...(options?.windowId !== undefined ? { windowId: options.windowId } : {}),
    ...(options?.tabId !== undefined ? { tabId: options.tabId } : {}),
    ...(options?.documentId !== undefined
      ? { documentId: options.documentId }
      : {}),
    ...(options?.instanceId !== undefined
      ? { instanceId: options.instanceId }
      : {}),
  }
}

/**
 * メッセージの宛先（{@link MessageTarget}）を組み立てるビルダー集です。
 *
 * @example
 * ```ts
 * import { targets } from '@midra/webext-utils/messaging'
 *
 * await messaging.to(targets.contentScript(tabId)).send('page:title')
 * await messaging.to(targets.contentScript(tabId, { world: 'MAIN' })).send('page:title')
 * await messaging.to(targets.sidePanel({ windowId })).notify('panel:refresh')
 * ```
 */
export const targets = Object.freeze({
  /** Background を宛先にします。 */
  background(): BackgroundTarget {
    return { context: 'background' }
  },

  /**
   * Content Script を宛先にします。
   *
   * `send` / `trySend` / `notify` / `tryNotify` では `frameId` 省略時にトップフレーム（`0`）、
   * `notifyAll` では省略時に全フレームを対象にします。
   */
  contentScript(
    tabId: number,
    options?: ContentScriptTargetOptions,
  ): ContentScriptTarget {
    return {
      context: 'content-script',
      tabId,
      ...(options?.world !== undefined ? { world: options.world } : {}),
      ...(options?.frameId !== undefined ? { frameId: options.frameId } : {}),
      ...(options?.documentId !== undefined
        ? { documentId: options.documentId }
        : {}),
      ...(options?.instanceId !== undefined
        ? { instanceId: options.instanceId }
        : {}),
    }
  },

  /** ポップアップを宛先にします。 */
  popup(options?: ViewTargetOptions): ViewTarget {
    return buildViewTarget('popup', options)
  },

  /** サイドパネルを宛先にします。 */
  sidePanel(options?: ViewTargetOptions): ViewTarget {
    return buildViewTarget('side-panel', options)
  },

  /** popout ウィンドウを宛先にします（関連タブではなく popout ページ自身）。 */
  popout(options?: ViewTargetOptions): ViewTarget {
    return buildViewTarget('popout', options)
  },

  /** オプションページを宛先にします。 */
  options(options?: ViewTargetOptions): ViewTarget {
    return buildViewTarget('options', options)
  },

  /** タブで開いた拡張機能ページを宛先にします。 */
  extensionPage(options?: ViewTargetOptions): ViewTarget {
    return buildViewTarget('extension-page', options)
  },

  /** DevTools ページを宛先にします。 */
  devtools(options?: ViewTargetOptions): ViewTarget {
    return buildViewTarget('devtools', options)
  },
})
