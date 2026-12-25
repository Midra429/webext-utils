/**
 * 拡張機能の実行場所・内部プロトコルで共有する定数です。
 */

export const VIEW_KINDS = [
  'popup',
  'side-panel',
  'options',
  'extension-page',
  'devtools',
] as const

export const REGISTERABLE_CONTEXT_KINDS = [
  'background',
  'content-script',
  ...VIEW_KINDS,
] as const

export const ENDPOINT_CONTEXT_KINDS = [
  'content-script',
  'popout',
  ...VIEW_KINDS,
] as const

export const VIEW_TARGET_CONTEXTS = ['popout', ...VIEW_KINDS] as const

export const POPOUT_PARAM = '__webext_utils_popout'
export const POPOUT_KEY_PREFIX = '__webext_utils:popout:'
export const POPOUT_TOKEN_PATTERN = /^[\w-]{16,128}$/
