import { getContext, registerContext, resolveContext } from '../../src/context'
import { bridgeMain } from './bridge'
import { report } from './report'
import { storageMain } from './storage'

void (async () => {
  await report('main-before-registration', () => getContext(), 'unknown')
  const stop = registerContext({ kind: 'content-script', world: 'MAIN' })
  await report('main', () => resolveContext(), 'content-script')
  stop()
})()

void bridgeMain()

void storageMain()
