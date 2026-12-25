import { getContext, registerContext, resolveContext } from '../../src/context'
import { POPOUT_PARAM } from '../../src/internal/popout-record'
import { bridgeView } from './bridge'
import { viewMessaging } from './messaging'
import { report } from './report'
import { storageView } from './storage'

const url = new URL(location.href)
if (url.searchParams.has(POPOUT_PARAM)) {
  void report('popout-before-verify', () => getContext(), 'unknown')
  void report('popout', () => resolveContext(), 'popout')
} else if (url.pathname.endsWith('/options.html')) {
  registerContext({ kind: 'options' })
  void report('options', () => resolveContext(), 'options')
} else {
  void bridgeView()
  void storageView()
  void (async () => {
    await report('extension-tab', () => resolveContext(), 'extension-page')
    await viewMessaging()
  })()
}
