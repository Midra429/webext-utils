import type { ContextInfo } from '../context'
import type { MessageSender } from './types'

import { getContext, resolveContext } from '../context'
import { getNativeMethod, getNativeValue } from '../internal/browser'
import { toWebextError } from '../internal/errors'
import { createMessagingError, parseNativeSender } from './protocol'

// A narrow native boundary, also used by deterministic multi-realm tests.
export class BrowserEnvironment {
  method = getNativeMethod
  value = getNativeValue
  context: { get(): ContextInfo; resolve(): Promise<ContextInfo> } = {
    get: getContext,
    resolve: resolveContext,
  }

  async call(path: string[], ...args: unknown[]): Promise<unknown> {
    const fn = this.method(...path)
    if (!fn) {
      throw createMessagingError(
        path[0] === 'storage' ? 'PERMISSION_DENIED' : 'CONTEXT_UNAVAILABLE',
        `${path.join('.')} がありません`,
      )
    }
    try {
      return await fn(...args)
    } catch (error) {
      throw toWebextError(path.join('.'), error)
    }
  }

  listen(
    path: string[],
    listener: (...args: unknown[]) => unknown,
  ): () => void {
    const addListener = this.method(...path, 'addListener')
    const removeListener = this.method(...path, 'removeListener')
    if (!addListener || !removeListener) {
      throw createMessagingError(
        'CONTEXT_UNAVAILABLE',
        `${path.join('.')} がありません`,
      )
    }
    addListener(listener)
    return () => {
      removeListener(listener)
    }
  }

  sender(nativeSender: unknown): MessageSender {
    const parsed = parseNativeSender(nativeSender, this.value('runtime', 'id'))
    const extensionRoot = this.method('runtime', 'getURL')?.('')
    return typeof extensionRoot === 'string' &&
      parsed.url?.startsWith(extensionRoot)
      ? { ...parsed, context: 'extension-page' }
      : parsed
  }

  ownSender(): MessageSender {
    return {
      id: String(this.value('runtime', 'id')),
      context: 'background',
      trust: 'extension',
    }
  }
}
