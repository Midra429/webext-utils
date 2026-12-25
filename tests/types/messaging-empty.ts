import { createMessaging } from '@midra/webext-utils/messaging'

const empty = createMessaging()
// @ts-expect-error no global declaration means no known names
void empty.send('arbitrary')
// @ts-expect-error no global declaration means no known handlers
empty.on('arbitrary', () => {})
const explicit = createMessaging<{ only: () => number }>()
const result: number = await explicit.send('only')
// @ts-expect-error only explicit keys are allowed
void explicit.send('other')
empty.installPageBridge({
  channel: 'empty',
  allowedOrigins: [],
  fromPage: {
    // @ts-expect-error unknown bridge rules are rejected when message map is empty
    arbitrary: { target: { context: 'background' } },
  },
})
empty.installPageBridge({
  channel: 'empty',
  allowedOrigins: [],
  toPage: {
    // @ts-expect-error unknown bridge rules are rejected when message map is empty
    arbitrary: {},
  },
})
void result
