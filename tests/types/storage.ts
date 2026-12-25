import type { PageBridge } from '@midra/webext-utils/messaging'

import { createStorage } from '@midra/webext-utils/storage'

type Schema = {
  'settings.theme': 'light' | 'dark'
  'settings.language': string
  'settings.notifications': boolean
  'settings.editor.fontSize': number
  'settingsExtra.theme': string
  'cache.lastTitle': string
}

const storage = createStorage<Schema>()
const theme: 'light' | 'dark' | undefined = await storage.get('settings.theme')
const themeWithDefault: 'light' | 'dark' = await storage.get(
  'settings.theme',
  'light',
)
// @ts-expect-error missing value must be considered without defaultValue
const unsafe: 'light' | 'dark' = await storage.get('settings.theme')
// @ts-expect-error defaultValue must match schema type
void storage.get('settings.theme', 123)
// @ts-expect-error unknown key
void storage.get('missing')
// @ts-expect-error value must match the key
void storage.set('settings.notifications', 'yes')
// @ts-expect-error undefined writes are forbidden
void storage.set('settings.theme', undefined)

const pair = await storage.getMany([
  'settings.theme',
  'settings.notifications',
] as const)
const t: 'light' | 'dark' | undefined = pair['settings.theme']
const n: boolean | undefined = pair['settings.notifications']
// @ts-expect-error keys preserve distinct value types
const wrong: boolean | undefined = pair['settings.theme']

const pairWithDefaults = await storage.getMany({
  'settings.theme': 'light',
  'settings.notifications': true,
})
const tDef: 'light' | 'dark' = pairWithDefaults['settings.theme']
const nDef: boolean = pairWithDefaults['settings.notifications']
declare const partialDefaults: Partial<{
  'settings.theme': 'light' | 'dark'
  'settings.notifications': boolean
}>
const partialResult = await storage.getMany(partialDefaults)
const partialTheme: 'light' | 'dark' | undefined =
  partialResult['settings.theme']
// @ts-expect-error optional keys in defaults remain optional in the result
const unsafePartialTheme: 'light' | 'dark' = partialResult['settings.theme']
void [partialTheme, unsafePartialTheme]
// @ts-expect-error getMany defaults reject excess keys
void storage.getMany({ 'settings.theme': 'light', extra: 1 })
// @ts-expect-error getMany defaults reject wrong value types
void storage.getMany({ 'settings.theme': 123 })

await storage.setMany({
  'settings.theme': 'dark',
  'settings.notifications': false,
})
// @ts-expect-error batch values preserve distinct types
void storage.setMany({ 'settings.theme': true })
// @ts-expect-error excess batch keys
void storage.setMany({ 'settings.theme': 'dark', extra: 1 })
const excess = { 'settings.theme': 'dark' as const, extra: 1 }
// @ts-expect-error excess keys through a variable
void storage.setMany(excess)
// @ts-expect-error batch cannot write undefined
void storage.setMany({ 'settings.theme': undefined })

const settings = storage.namespace('settings')
await settings.namespace('editor').set('fontSize', 16)
await storage.namespace('settings.editor').set('fontSize', 18)
// @ts-expect-error namespace only matches a dot boundary
void settings.get('Extra.theme')
// @ts-expect-error namespace cannot escape
void settings.get('cache.lastTitle')
// @ts-expect-error full keys are stripped
void settings.set('settings.theme', 'dark')
// @ts-expect-error unknown namespace
storage.namespace('missing')
// @ts-expect-error leaf is not a namespace
storage.namespace('settings.theme')

settings.watch('theme', (c) => {
  const old: 'light' | 'dark' | undefined = c.oldValue
  const next: 'light' | 'dark' | undefined = c.newValue
  void [old, next]
})
// @ts-expect-error observer parameter cannot assume a number
settings.watch('theme', (c: { newValue: number }) => {
  void c
})

settings.watchMany(['notifications', 'editor.fontSize'], (c) => {
  if (c.key === 'notifications') {
    const value: boolean | undefined = c.newValue
    void value
  } else if (c.key === 'editor.fontSize') {
    const value: number | undefined = c.oldValue
    void value
  }
})

await settings.migrate({
  version: 1,
  steps: {
    1: (draft) => {
      const previous: unknown = draft.get('oldKey')
      // @ts-expect-error old storage has no current schema type
      const current: string = draft.get('theme')
      draft.remove('oldKey')
      draft.set('theme', 'light')
      // @ts-expect-error JSON only
      draft.set('bad', undefined)
      void [previous, current]
    },
  },
})

createStorage<Schema>({
  validate: {
    'settings.theme': (value): value is 'dark' | 'light' =>
      value === 'dark' || value === 'light',
  },
})
// @ts-expect-error validators are type guards for the corresponding value
createStorage<Schema>({ validate: { 'settings.theme': () => true } })
const numberGuard = (v: unknown): v is number => typeof v === 'number'
// @ts-expect-error the guarded type must match the schema
createStorage<Schema>({ validate: { 'settings.theme': numberGuard } })
// @ts-expect-error schemas must be JSON
createStorage<{ callback: () => void }>()
// @ts-expect-error invalid area
createStorage<Schema>({ area: 'managed' })

declare const bridge: PageBridge
settings.exposeToPage(bridge, {
  read: ['theme'],
  write: ['theme'],
  watch: ['theme'],
  validate: {
    theme: (v): v is 'dark' | 'light' => v === 'dark' || v === 'light',
  },
})
// @ts-expect-error namespace exposure keys must be relative
settings.exposeToPage(bridge, { read: ['settings.theme'], validate: {} })
settings.exposeToPage(bridge, {
  read: ['theme'],
  // @ts-expect-error validator output type must match the schema
  validate: { theme: (v): v is number => typeof v === 'number' },
})

const subscription = settings.watchMany(
  ['theme', 'notifications'],
  (change) => {
    if (change.key === 'theme') {
      const value: 'light' | 'dark' | undefined = change.newValue
      void value
    } else {
      const value: boolean | undefined = change.oldValue
      void value
    }
  },
  {
    onError: (error) => {
      const code: string = error.code
      void code
    },
  },
)
const ready: Promise<void> = subscription.ready
subscription()

settings.watchAll((change) => {
  const key: string = change.key
  const value: unknown = change.newValue
  // @ts-expect-error unselected namespace keys cannot be narrowed from the schema
  const unsafeKey: 'theme' = change.key
  // @ts-expect-error unknown keys may carry other value types
  const unsafeValue: string | undefined = change.newValue
  void [key, value, unsafeKey, unsafeValue]
})
// @ts-expect-error selected keys must belong to this namespace
settings.watchMany(['missing'], () => {})

void [theme, themeWithDefault, unsafe, t, n, wrong, tDef, nDef, ready]
