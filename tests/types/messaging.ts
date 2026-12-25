import type {
  Delivery,
  MessageSender,
  MessageTarget,
  NotificationReport,
  Subscription,
} from '@midra/webext-utils/messaging'

import { createMessaging, targets } from '@midra/webext-utils/messaging'

declare global {
  interface WebextMessages {
    'settings:get': () => Promise<{ theme: 'light' | 'dark' }>
    'page:title': () => string
    'page:highlight': (data: { selector: string }) => void
    'ui:changed': (data: { theme: 'light' | 'dark' }) => void
    optional: (data?: { value: number }) => number
    multiArg: (a: string, b: number) => void
  }
}

const messaging = createMessaging()
const title: string = await messaging.send('page:title')
const settings: { theme: 'light' | 'dark' } =
  await messaging.send('settings:get')
const optionalA: number = await messaging.send('optional')
const optionalB: number = await messaging.send('optional', { value: 1 })
const changed: void = await messaging.notify('ui:changed', { theme: 'light' })
const triedSend: Delivery<string> = await messaging.trySend('page:title')
const triedNotify: Delivery<void> = await messaging.tryNotify('ui:changed', {
  theme: 'dark',
})

const scoped = messaging.to(targets.popup())
const report: NotificationReport = await scoped.notifyAll('ui:changed', {
  theme: 'dark',
})
const scopedTitle: string = await messaging
  .to(targets.contentScript(1, { world: 'MAIN' }), { timeoutMs: 5000 })
  .send('page:title')
const scopedTry: Delivery<string> = await messaging
  .to(targets.sidePanel({ windowId: 2 }))
  .trySend('page:title')

const sub: Subscription = messaging.on('page:title', (_data, sender) => {
  const native: MessageSender = sender
  void native
  return 'title'
})
const subReady: Promise<void> = sub.ready
sub()
messaging.on('settings:get', () => Promise.resolve({ theme: 'dark' as const }))
messaging.on('page:title', () => 'short')

// @ts-expect-error unknown names do not widen to string
void messaging.send('missing:name')
// @ts-expect-error multi-argument functions are excluded from MessageName
void messaging.send('multiArg', 'a')
// @ts-expect-error no-argument message rejects extra argument
void messaging.send('page:title', undefined)
// @ts-expect-error required data cannot be omitted
void messaging.send('page:highlight')
// @ts-expect-error incorrect payload
void messaging.send('page:highlight', { selector: 123 })
// @ts-expect-error notifications require response void
void messaging.notify('page:title')
// @ts-expect-error tryNotify requires response void
void messaging.tryNotify('page:title')
// @ts-expect-error wrong handler response
messaging.on('page:title', () => 123)
// @ts-expect-error async handler response is checked
messaging.on('page:title', () => Promise.resolve(123))
// @ts-expect-error wrong void handler response
messaging.on('ui:changed', () => 123)
// @ts-expect-error wrong handler parameter
messaging.on('page:highlight', (_data: number) => {})

// @ts-expect-error background target cannot include tabId
messaging.to({ context: 'background', tabId: 1 })
// @ts-expect-error content script requires tabId
messaging.to({ context: 'content-script' })
// @ts-expect-error view target cannot include frameId
const bad: MessageTarget = { context: 'popup', frameId: 0 }

const frame: MessageTarget = targets.contentScript(1, {
  world: 'ISOLATED',
  frameId: 0,
  documentId: 'doc',
  instanceId: 'instance',
})
const main: MessageTarget = targets.contentScript(1, { world: 'MAIN' })

const override = createMessaging<{
  'page:title': (data: { trim: boolean }) => { text: string }
  own: () => boolean
}>()
const overridden: { text: string } = await override
  .to(frame)
  .send('page:title', { trim: true })
const inherited: { theme: 'light' | 'dark' } =
  await override.send('settings:get')
const own: boolean = await override.send('own')
// @ts-expect-error overridden name now requires data
void override.send('page:title')
// @ts-expect-error overridden response replaces global response
const old: string = await override.send('page:title', { trim: true })

const page = createMessaging({ bridge: { channel: 'public' } })
const pageTitle: string = await page.send('page:title')

// Optional fromPage / toPage and omitted validators for no-arg / void messages
const bridge = messaging.installPageBridge({
  channel: 'public',
  allowedOrigins: ['https://example.com'],
  fromPage: {
    'ui:changed': {
      target: targets.background(),
      validateData: (v: unknown): v is { theme: 'light' | 'dark' } =>
        typeof v === 'object' &&
        v !== null &&
        'theme' in v &&
        (v.theme === 'light' || v.theme === 'dark'),
    },
    'page:title': {
      target: targets.background(),
      validateResponse: (v: unknown): v is string => typeof v === 'string',
    },
  },
  toPage: {
    'page:title': {
      validateResponse: (v: unknown): v is string => typeof v === 'string',
    },
  },
})
bridge.dispose()

// Can omit toPage or fromPage
messaging.installPageBridge({
  channel: 'from-only',
  allowedOrigins: [],
  fromPage: {},
})

messaging.installPageBridge({
  channel: 'public',
  allowedOrigins: [],
  toPage: {
    // @ts-expect-error optional-data messages still require validateData
    optional: {
      validateResponse: (v: unknown): v is number => typeof v === 'number',
    },
  },
})

messaging.installPageBridge({
  channel: 'public',
  allowedOrigins: [],
  toPage: {
    // @ts-expect-error non-void response requires validateResponse
    'page:title': {},
  },
})

messaging.installPageBridge({
  channel: 'public',
  allowedOrigins: [],
  toPage: {
    'page:title': {
      // @ts-expect-error validator response must match the message contract
      validateResponse: (v: unknown): v is number => typeof v === 'number',
    },
  },
})

messaging.installPageBridge({
  channel: 'public',
  allowedOrigins: [],
  toPage: {
    // @ts-expect-error policy names must be known
    missing: {
      validateData: (v: unknown): v is undefined => v === undefined,
      validateResponse: (v: unknown): v is void => v === undefined,
    },
  },
})

void [
  title,
  settings,
  optionalA,
  optionalB,
  changed,
  triedSend,
  triedNotify,
  report,
  scopedTitle,
  scopedTry,
  subReady,
  bad,
  main,
  overridden,
  inherited,
  own,
  old,
  pageTitle,
]
