import type { ErrorCode } from '../internal/errors'
import type { Subscription } from '../internal/types'

declare global {
  /**
   * アプリケーション全体で共有するメッセージの型定義です。
   *
   * 宣言をマージすると、型引数なしの `createMessaging()` でもメッセージ名と型が推論されます。
   * 各メッセージは関数シグネチャ `(data: 送信データ) => 応答` で定義します（引数は 0 個または 1 個）。
   *
   * @example
   * ```ts
   * declare global {
   *   interface WebextMessages {
   *     'settings:get': () => { theme: 'light' | 'dark' }
   *     'ui:changed': (data: { theme: string }) => void
   *   }
   * }
   * ```
   */
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface WebextMessages {}
}

/**
 * メッセージの型定義です。キーがメッセージ名、値が関数シグネチャです。
 *
 * - 引数なし `() => R`: 送信データなし
 * - 引数 1 つ `(data: D) => R`: 送信データあり（`(data?: D) => R` で省略可能）
 * - 戻り値 `void`: 通知（`notify` / `tryNotify` / `notifyAll`）でも送信可能
 * - 戻り値が `Promise<R>` の場合は `Awaited<R>` として扱います
 * - 引数が 2 つ以上の関数、ジェネリック関数、オーバーロードは非対応です
 *
 * @example
 * ```ts
 * type Messages = {
 *   'app:version': () => string
 *   'tab:highlight': (data: { selector: string }) => boolean
 *   'ui:changed': (data: { theme: 'light' | 'dark' }) => void
 * }
 * ```
 */
export type MessageMap = Record<string, (...args: never[]) => unknown>

/** Background を宛先にします（既定の宛先）。 */
export interface BackgroundTarget {
  context: 'background'
  instanceId?: never
  tabId?: never
  windowId?: never
  frameId?: never
  documentId?: never
  world?: never
}

/**
 * Content Script を宛先にします。`tabId` は必須です。
 *
 * - `send` / `trySend` / `notify` / `tryNotify`: `frameId` を省略するとトップフレーム（`0`）を対象にします。
 * - `notifyAll`: `frameId` を省略するとタブ内のすべてのフレームを対象にします。
 */
export interface ContentScriptTarget {
  context: 'content-script'
  /** 宛先のタブ ID です。 */
  tabId: number
  /**
   * 宛先のワールドです。
   *
   * @default 'ISOLATED'
   */
  world?: 'ISOLATED' | 'MAIN'
  /**
   * 宛先のフレーム ID です。
   * 単一宛先の送信では既定で `0`、`notifyAll` では省略時に全フレームを対象にします。
   */
  frameId?: number
  /** 宛先の文書 ID です。 */
  documentId?: string
  /** 宛先のインスタンス ID です。 */
  instanceId?: string
  windowId?: never
}

/** 拡張機能のページ（ポップアップ・サイドパネル・popout・タブなど）の種類です。 */
export type ViewTargetContext =
  'popup' | 'side-panel' | 'popout' | 'options' | 'extension-page' | 'devtools'

/** 拡張機能のページを宛先にします。指定した条件をすべて満たすページに届きます。 */
export interface ViewTarget {
  context: ViewTargetContext
  /** 宛先のページがあるウィンドウの ID です。 */
  windowId?: number
  /** 宛先のページがあるタブの ID です（popout の関連タブではありません）。 */
  tabId?: number
  /** 宛先のインスタンス ID です。 */
  instanceId?: string
  /** 宛先の文書 ID です。 */
  documentId?: string
  frameId?: never
  world?: never
}

/**
 * メッセージの宛先です。`context` で種類を選びます。
 * `targets` ビルダーでも組み立てられます。
 *
 * @example
 * ```ts
 * targets.background()
 * targets.contentScript(42)
 * targets.sidePanel({ windowId: 1 })
 * ```
 */
export type MessageTarget = BackgroundTarget | ContentScriptTarget | ViewTarget

/** `targets.contentScript()` の追加オプションです。 */
export interface ContentScriptTargetOptions {
  world?: 'ISOLATED' | 'MAIN'
  frameId?: number
  documentId?: string
  instanceId?: string
}

/** `targets.popup()` などの拡張機能ページ宛先オプションです。 */
export interface ViewTargetOptions {
  windowId?: number
  tabId?: number
  documentId?: string
  instanceId?: string
}

/** 受信ハンドラーに渡される送信元の情報です。ブラウザが確認した値だけを含みます。 */
export interface MessageSender {
  /** 送信元の大分類です。 */
  readonly context: 'background' | 'content-script' | 'extension-page'
  /** 送信元の拡張機能 ID です（常にこの拡張機能）。 */
  readonly id: string
  /**
   * 送信元の信頼度です。
   *
   * - `extension`: 拡張機能のコードからの送信
   * - `page`: MAIN world（Web ページと同じ権限）からブリッジ経由で届いた送信
   */
  readonly trust: 'extension' | 'page'
  readonly tabId?: number
  readonly frameId?: number
  readonly windowId?: number
  readonly documentId?: string
  readonly url?: string
}

/** `messaging.to(target, options)` のオプションです。 */
export interface TargetSendOptions {
  /**
   * 応答を待つ時間（ミリ秒）です。
   *
   * @default 10000
   */
  timeoutMs?: number
}

/** `trySend` / `tryNotify` の結果です。 */
export type Delivery<T> =
  | { readonly delivered: true; readonly value: T }
  | { readonly delivered: false }

/** `notifyAll` の結果です。宛先に一致した受信側ごとの配信結果を持ちます。 */
export interface NotificationReport {
  readonly results: readonly (
    | { readonly instanceId: string; readonly delivered: true }
    | {
        readonly instanceId: string
        readonly delivered: false
        readonly error: { readonly code: ErrorCode; readonly message: string }
      }
  )[]
}

/** 型引数 `O` とグローバルの {@link WebextMessages} を統合したメッセージ型です。 */
export type ResolvedMessages<O> = Omit<WebextMessages, keyof O> & O

/** メッセージ名の一覧です（引数 0 個または 1 個の関数シグネチャだけを対象にします）。 */
export type MessageName<M> = {
  [K in keyof M]: M[K] extends (...args: infer Params) => unknown
    ? Params extends [] | [unknown?]
      ? K
      : never
    : never
}[keyof M] &
  string

/** メッセージ `K` の送信データの型です。引数なしの場合は `undefined` です。 */
export type MessageData<M, K extends PropertyKey> = K extends keyof M
  ? M[K] extends (...args: infer Params) => unknown
    ? Params extends []
      ? undefined
      : Params extends [infer Data]
        ? Data
        : Params extends [(infer Data)?]
          ? Data | undefined
          : never
    : never
  : never

/** メッセージ `K` の応答の型です（`Promise<R>` は `Awaited<R>` に正規化されます）。 */
export type MessageResponse<M, K extends PropertyKey> = K extends keyof M
  ? M[K] extends (...args: never[]) => infer Response
    ? Awaited<Response>
    : never
  : never

/** 応答が `void` のメッセージ名（`notify` / `tryNotify` / `notifyAll` で送れる名前）です。 */
export type NotificationName<M> = {
  [K in MessageName<M>]: [MessageResponse<M, K>] extends [void] ? K : never
}[MessageName<M>]

type MessageArgs<M, K extends MessageName<M>> = M[K] extends (
  ...args: infer Params
) => unknown
  ? Params extends []
    ? []
    : Params extends [infer Data]
      ? undefined extends Data
        ? [data?: Data]
        : void extends Data
          ? [data?: Data]
          : [data: Data]
      : Params
  : never

/** メッセージ `K` の受信ハンドラーです。応答を返します（Promise も可）。 */
export type MessageHandler<M, K extends MessageName<M>> = (
  data: MessageData<M, K>,
  sender: MessageSender,
) => MessageResponse<M, K> | Promise<MessageResponse<M, K>>

/**
 * 宛先とオプションを固定した送信クライアントです。`messaging.to(target, options?)` で作成します。
 *
 * @example
 * ```ts
 * const tab = messaging.to(targets.contentScript(tabId))
 * const title = await tab.send('page:title')
 * const report = await tab.notifyAll('ui:changed', { theme: 'dark' })
 * ```
 */
export interface ScopedMessagingClient<O = Record<never, never>> {
  /** 指定した宛先へメッセージを送信し、応答を受け取ります。 */
  send<K extends MessageName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<MessageResponse<ResolvedMessages<O>, K>>
  /**
   * 指定した宛先へメッセージを送信します。
   * 受信側がない場合（`NO_RECEIVER`）は例外を投げず `{ delivered: false }` を返します。
   */
  trySend<K extends MessageName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<Delivery<MessageResponse<ResolvedMessages<O>, K>>>
  /** 指定した宛先へ応答のない通知を送信します。受信側の処理完了を待ちます。 */
  notify<K extends NotificationName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<void>
  /**
   * 指定した宛先へ応答のない通知を送信します。
   * 受信側がない場合（`NO_RECEIVER`）は例外を投げず `{ delivered: false }` を返します。
   */
  tryNotify<K extends NotificationName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<Delivery<void>>
  /**
   * 宛先に一致するすべての受信側へ通知します。
   * Content Script 宛てで `frameId` を省略した場合は全フレームに届きます。
   */
  notifyAll<K extends NotificationName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<NotificationReport>
}

/**
 * 型付きのメッセージ送受信クライアントです。`createMessaging()` で作成します。
 *
 * ルートの `send` / `trySend` / `notify` / `tryNotify` は Background 宛てです。
 * Background 以外への送信やタイムアウト指定は {@link to} を使います。
 *
 * @typeParam O メッセージの型定義（{@link MessageMap}）。グローバルの {@link WebextMessages} と統合され、同名は `O` が優先されます
 */
export interface MessagingClient<O = Record<never, never>> {
  /**
   * Background へメッセージを送信し、応答を受け取ります。
   *
   * @throws {WebextError} `NO_RECEIVER` / `TIMEOUT` / `HANDLER_ERROR` など
   *
   * @example
   * ```ts
   * const settings = await messaging.send('settings:get')
   * ```
   */
  send<K extends MessageName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<MessageResponse<ResolvedMessages<O>, K>>
  /**
   * Background へメッセージを送信します。
   * 受信側がない場合（`NO_RECEIVER`）は例外を投げず `{ delivered: false }` を返します。
   */
  trySend<K extends MessageName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<Delivery<MessageResponse<ResolvedMessages<O>, K>>>
  /**
   * Background へ応答のない通知を送信します。受信ハンドラーの処理完了を待ちます。
   *
   * 応答の型が `void` のメッセージだけ送れます。
   */
  notify<K extends NotificationName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<void>
  /**
   * Background へ応答のない通知を送信します。
   * 受信側がない場合（`NO_RECEIVER`）は例外を投げず `{ delivered: false }` を返します。
   */
  tryNotify<K extends NotificationName<ResolvedMessages<O>>>(
    name: K,
    ...args: MessageArgs<ResolvedMessages<O>, K>
  ): Promise<Delivery<void>>
  /**
   * 宛先とタイムアウトを指定した送信クライアントを返します。
   *
   * @example
   * ```ts
   * const title = await messaging.to(targets.contentScript(tabId)).send('page:title')
   * const report = await messaging
   *   .to(targets.contentScript(tabId), { timeoutMs: 3000 })
   *   .notifyAll('ui:changed', { theme: 'dark' })
   * ```
   */
  to(
    target: MessageTarget,
    options?: TargetSendOptions,
  ): ScopedMessagingClient<O>
  /**
   * 受信ハンドラーを登録します。同じ JavaScript 環境で同じ名前は 1 つだけ登録できます。
   *
   * 戻り値は {@link Subscription} です。関数として呼ぶと解除し、`ready` で登録完了を待てます。
   * 複数のハンドラーをまとめて待つ場合は {@link ready} を使ってください。
   *
   * @example
   * ```ts
   * const sub = messaging.on('settings:get', async () => ({ theme: 'dark' }))
   * await sub.ready
   * ```
   */
  on<K extends MessageName<ResolvedMessages<O>>>(
    name: K,
    handler: MessageHandler<ResolvedMessages<O>, K>,
  ): Subscription
  /**
   * ISOLATED world の Content Script で、MAIN world に公開するブリッジを設置します。
   *
   * 公開するメッセージ名・宛先・validator を明示したものだけが通信できます。
   * 詳しくは `docs/main-world.md` を参照してください。
   */
  installPageBridge(options: PageBridgeOptions<O>): PageBridge
  /** 登録済みハンドラーの Background への登録が完了するまで待ちます。 */
  ready(): Promise<void>
  /** このクライアントのハンドラーとブリッジをすべて解除します。以後は使えません。 */
  dispose(): void
}

/** `createMessaging()` のオプションです。 */
export interface MessagingOptions {
  /**
   * MAIN world で使う場合に、ISOLATED world が設置したブリッジのチャネルを指定します。
   *
   * チャネル名は通信の識別子であり、秘密情報や認証ではありません。
   */
  bridge?: { channel: string }
}

/** 設置したブリッジです。 */
export interface PageBridge {
  /** ブリッジを撤去します。 */
  dispose(): void
}

type DataValidatorField<D> = [D] extends [undefined]
  ? {
      /** 送信データを検査します。引数なしメッセージでは省略できます（既定で `undefined` のみ許可）。 */
      validateData?: (value: unknown) => value is D
    }
  : {
      /** 送信データを検査します。 */
      validateData: (value: unknown) => value is D
    }

type ResponseValidatorField<R> = [R] extends [void]
  ? {
      /** 応答を検査します。`void` 応答では省略できます（省略時は応答値を破棄して `undefined` を返します）。 */
      validateResponse?: (value: unknown) => value is R
    }
  : {
      /** 応答を検査します。 */
      validateResponse: (value: unknown) => value is R
    }

/**
 * ブリッジで公開するメッセージの validator です。
 *
 * 引数なしメッセージでは `validateData`、`void` 応答では `validateResponse` を省略できます。
 */
export type PageMessageRule<D, R> = DataValidatorField<D> &
  ResponseValidatorField<R>

type ToPagePolicy<M> = [MessageName<M>] extends [never]
  ? Record<string, never>
  : {
      [K in MessageName<M>]?: PageMessageRule<
        MessageData<M, K>,
        MessageResponse<M, K>
      >
    }

type FromPagePolicy<M> = [MessageName<M>] extends [never]
  ? Record<string, never>
  : {
      [K in MessageName<M>]?: PageMessageRule<
        MessageData<M, K>,
        MessageResponse<M, K>
      > & {
        target: MessageTarget
      }
    }

/** `installPageBridge()` のオプションです。 */
export interface PageBridgeOptions<O = Record<never, never>> {
  /** チャネル名です。MAIN world 側の `bridge.channel` と同じ値にします。 */
  channel: string
  /** ブリッジを有効にするページのオリジンです（例: `'https://example.com'`）。 */
  allowedOrigins: readonly string[]
  /** MAIN world から送信できるメッセージです。宛先は固定です。 */
  fromPage?: FromPagePolicy<ResolvedMessages<O>>
  /** MAIN world で受信できるメッセージです。 */
  toPage?: ToPagePolicy<ResolvedMessages<O>>
}
