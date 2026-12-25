import type {
  ContextInfo,
  ContextRegistration,
  Unsubscribe,
} from '@midra/webext-utils/context'

import {
  getContext,
  isWebextError,
  registerContext,
  resolveContext,
  WebextError,
} from '@midra/webext-utils/context'

const info: ContextInfo = getContext()
const pending: Promise<ContextInfo> = resolveContext()
const stop: Unsubscribe = registerContext({
  kind: 'content-script',
  world: 'MAIN',
})
stop()
if (info.kind === 'popout') {
  const id: number = info.windowId
  const origin: 'popup' | 'side-panel' = info.origin
  const associated: number | undefined = info.associatedTabId
  void [id, origin, associated]
}
if (info.kind === 'content-script') {
  const world: 'MAIN' | 'ISOLATED' = info.world
  void world
}
if (info.kind === 'background') {
  // @ts-expect-error the Background implementation differs per browser and is not exposed
  void info.implementation
}
// @ts-expect-error popout-only metadata requires narrowing
void info.origin
// @ts-expect-error window identity is optional outside the popout branch
const unsafe: number = info.windowId
// @ts-expect-error MAIN is not a standalone context kind
registerContext({ kind: 'MAIN' })
// @ts-expect-error execution world is required
registerContext({ kind: 'content-script' })
// @ts-expect-error identity cannot be supplied by registration
registerContext({ kind: 'popup', tabId: 123 })
// @ts-expect-error popout requires a verified record
registerContext({ kind: 'popout' })
// @ts-expect-error unknown cannot be registered
const registration: ContextRegistration = { kind: 'unknown' }
// @ts-expect-error public snapshots cannot be mutated
info.kind = 'popup'
const error: unknown = new WebextError('INVALID_ARGUMENT', 'example', 'bad')
if (isWebextError(error)) {
  const operation: string = error.operation
  void operation
}
void [pending, unsafe, registration]
