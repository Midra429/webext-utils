import type { Unsubscribe } from '../../internal/types'
import type { PageBridge } from '../types'

import { createMessagingError } from '../protocol'

export interface PageService {
  request(data: unknown, emit: (value: unknown) => void): Promise<unknown>
  reset(): void
}

export const serviceHosts = new WeakMap<PageBridge, Map<string, PageService>>()

export function registerService(
  bridge: PageBridge,
  serviceName: string,
  service: PageService,
): Unsubscribe {
  const host = serviceHosts.get(bridge)
  if (!host) {
    throw createMessagingError(
      'ACCESS_DENIED',
      '有効な ISOLATED world のブリッジが必要です',
    )
  }
  if (host.has(serviceName)) {
    throw createMessagingError(
      'INVALID_ARGUMENT',
      'このサービスはすでにページに公開されています',
    )
  }
  host.set(serviceName, service)
  return () => {
    if (host.get(serviceName) === service) {
      service.reset()
      host.delete(serviceName)
    }
  }
}

export interface ServiceClient {
  request(name: string, data: unknown): Promise<unknown>
  listen(name: string, callback: (value: unknown) => void): Unsubscribe
  reconnect(callback: () => void): Unsubscribe
  dispose(): void
}

export const serviceClients = new WeakMap<object, ServiceClient>()
