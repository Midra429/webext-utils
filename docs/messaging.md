# messaging

Background・Content Script・拡張機能のページ（ポップアップ・サイドパネル・popout・タブ）の間で、型付きのメッセージを送受信します。

```ts
import {
  createMessaging,
  startMessagingBackground,
  targets,
} from '@midra/webext-utils/messaging'
```

## 型の定義

メッセージは関数シグネチャ `(data) => response` で定義します。

```ts
type Messages = {
  'settings:get': () => { theme: 'light' | 'dark' }
  'tab:highlight': (data: { selector: string }) => boolean
  'ui:changed': (data: { theme: string }) => void // 通知
  optional: (data?: { value: number }) => number
}

const messaging = createMessaging<Messages>()
```

- 引数なし `() => R`: 送信データなし（呼び出し時も引数を渡しません）。
- 引数 1 つ `(data: D) => R`: 送信データあり（`(data?: D) => R` で省略可能）。
- 戻り値 `void`: `notify` / `tryNotify` / `notifyAll` で送れます。
- 戻り値 `Promise<R>` は `Awaited<R>` に正規化されます。
- 引数が 2 つ以上の関数は `MessageName` から除外されます。ジェネリック関数やオーバーロードは非対応です。

型をすべてのファイルで共有する場合は、グローバルの `WebextMessages` を拡張します。型引数なしの `createMessaging()` でも推論されます。

```ts
declare global {
  interface WebextMessages {
    'settings:get': () => { theme: 'light' | 'dark' }
  }
}

const messaging = createMessaging() // WebextMessages の型を使う
```

型引数とグローバル宣言の両方がある場合は統合され、同じ名前は型引数が優先されます。

## 初期化

Background では最初の `await` より前にルーターを開始し、受信ハンドラーを登録します。

```ts
// background.ts
startMessagingBackground()

const messaging = createMessaging<Messages>()
messaging.on('settings:get', async () => ({ theme: 'dark' }))
```

Background 以外で受信する場合は、`on()` が返す `Subscription` の `ready` または `messaging.ready()` で Background への登録完了を待ってから、送信側に知らせてください。

```ts
// content.ts
const messaging = createMessaging<Messages>()
const sub = messaging.on('tab:highlight', ({ selector }) => {
  return document.querySelector(selector) !== null
})
await sub.ready // または複数登録後に await messaging.ready()
```

Background 以外の受信には Manifest の `storage` 権限が必要です（Background の再起動後に受信先を復元するため）。

## API

| API                          | 説明                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `send(name, data?)`          | Background へ送信して応答を受け取る                                                                              |
| `trySend(name, data?)`       | Background へ送信する。受信側がないとき例外ではなく `{ delivered: false }` を返す                                |
| `notify(name, data?)`        | Background へ応答のない通知を送る（受信側の処理完了を待つ）                                                      |
| `tryNotify(name, data?)`     | Background へ通知を送る。受信側がないとき `{ delivered: false }` を返す                                          |
| `to(target, options?)`       | 宛先と `timeoutMs` を固定した送信クライアントを返す（`send` / `trySend` / `notify` / `tryNotify` / `notifyAll`） |
| `on(name, handler)`          | 受信ハンドラーを登録する。`Subscription`（解除関数 + `ready`）を返す                                             |
| `ready()`                    | 登録済みハンドラーの Background への登録完了を待つ                                                               |
| `installPageBridge(options)` | MAIN world に公開するブリッジを設置する（[MAIN world](main-world.md)）                                           |
| `dispose()`                  | このクライアントのハンドラー・ブリッジ・待機中の処理をすべて解除する                                             |
| `startMessagingBackground()` | Background でルーターを開始する                                                                                  |

### `trySend` / `tryNotify`

受信側が存在しない可能性がある場合は `trySend` / `tryNotify` を使います。結果は常に `Delivery<T>`（`{ delivered: true, value } | { delivered: false }`）です。

```ts
const result = await messaging.trySend('settings:get')
if (result.delivered) console.log(result.value.theme)
```

`{ delivered: false }` になるのは `NO_RECEIVER` だけです。タイムアウトやハンドラーの例外はそのまま投げます。

## 宛先と `to(target, options?)`

Background 以外への送信や `timeoutMs`（既定 10,000 ms）の指定はすべて `to(target, options?)` を使います。`targets` ビルダーでも素のオブジェクトでも指定できます。

| ビルダー                              | 宛先オブジェクト                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `targets.background()`                | `{ context: 'background' }`                                                        |
| `targets.contentScript(tabId, opts?)` | `{ context: 'content-script', tabId, frameId?, world?, documentId?, instanceId? }` |
| `targets.popup(opts?)`                | `{ context: 'popup', windowId?, tabId?, documentId?, instanceId? }`                |
| `targets.sidePanel(opts?)`            | `{ context: 'side-panel', ... }`                                                   |
| `targets.popout(opts?)`               | `{ context: 'popout', ... }`                                                       |
| `targets.options(opts?)`              | `{ context: 'options', ... }`                                                      |
| `targets.extensionPage(opts?)`        | `{ context: 'extension-page', ... }`                                               |
| `targets.devtools(opts?)`             | `{ context: 'devtools', ... }`                                                     |

- 条件はすべて AND で照合します。
- Content Script の `world` の既定値は `ISOLATED` です。MAIN world へ送る場合は `targets.contentScript(tabId, { world: 'MAIN' })` を使います。
- **重要**: `targets.contentScript(tabId)` で `frameId` を省略した場合、`send` / `trySend` / `notify` / `tryNotify` ではトップフレーム（`0`）のみを対象にし、`notifyAll` ではタブ内のすべてのフレームを対象にします。
- 一致する受信側がない場合は `NO_RECEIVER`、単一送信で複数一致した場合は送信前に `AMBIGUOUS_TARGET` です。

```ts
// サイドパネルに送る
await messaging.to(targets.sidePanel({ windowId })).notify('panel:refresh')

// タイムアウトを指定して Content Script に送る
const title = await messaging
  .to(targets.contentScript(tabId), { timeoutMs: 3000 })
  .send('page:title')

// タブ内のすべてのフレームに通知する
const report = await messaging
  .to(targets.contentScript(tabId))
  .notifyAll('ui:changed', { theme: 'dark' })
for (const result of report.results) {
  if (!result.delivered) console.warn(result.instanceId, result.error.code)
}
```

## 送信元

受信ハンドラーは常に `(data, sender)` を受け取ります。第 2 引数の `MessageSender` はブラウザが確認した値だけを含みます。

```ts
messaging.on('tab:highlight', (data, sender) => {
  sender.context // 'background' | 'content-script' | 'extension-page'
  sender.tabId // Content Script からの送信ならタブ ID
  sender.trust // 'extension' | 'page'（MAIN world からの送信は 'page'）
  return true
})
```

`trust: 'page'` の送信は Web ページと同じ信頼度です。権限の必要な処理を行う前に内容を検証してください。

## 送受信できるデータ

JSON 互換の値（有限の数値・文字列・真偽値・`null`・配列・プレーンオブジェクト）だけを扱います。

- トップレベルの `undefined` は「データなし」として送れます。
- `Date`・`Map`・`Set`・関数・循環参照・オブジェクト内の `undefined` などは `SERIALIZATION_ERROR` です（気づかないうちに変換されることはありません）。
- 1 メッセージは深さ 64、要素数 100,000、UTF-8 で 1 MiB までです。

## 寿命と再接続

- 1 つの JavaScript 環境（ページ・Content Script）につき 1 本の接続を共有します。同じ名前のハンドラーは 1 つだけ登録できます。
- Background が停止・再起動しても、次の送信時に受信先を復元します。定期的な通信（heartbeat）はしません。
- 送信中に失われた要求は自動で再送しません。解除やタイムアウトは既に始まった処理を取り消しません。
- ページを閉じるときは `dispose()` を呼ぶと、ハンドラーと待機中の処理をまとめて解除できます。

## エラー

| コード                | 原因                                          |
| --------------------- | --------------------------------------------- |
| `NO_RECEIVER`         | 宛先に一致する受信ハンドラーがない            |
| `AMBIGUOUS_TARGET`    | 単一送信の宛先に複数一致した                  |
| `ROUTER_UNAVAILABLE`  | Background でルーターが起動していない         |
| `TIMEOUT`             | `timeoutMs` 内に応答がなかった                |
| `TRANSPORT_CLOSED`    | 接続が切れた、または解除・破棄された          |
| `HANDLER_ERROR`       | 受信ハンドラーが例外を投げた                  |
| `SERIALIZATION_ERROR` | JSON 互換ではないデータ                       |
| `CONTEXT_UNAVAILABLE` | 実行場所を特定できない（例: 判定前の popout） |

その他は [エラー](errors.md) を参照してください。
