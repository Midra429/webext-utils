import type { Subscription } from '../internal/types'
import type { SidePanelEvent } from './types'

export type SidePanelEventType = 'opened' | 'closed'

export interface SidePanelHub {
  publish(type: SidePanelEventType, event: SidePanelEvent): void
}

/**
 * Background-only cache of windows whose panel is open (Chrome). It lets an
 * action click toggle synchronously, inside the user gesture.
 */
let openWindows: Set<number> | undefined

/** Set while startSidePanelBackground() is active in this realm. */
let activeHub: SidePanelHub | undefined

/** Active panel page registration in this realm. */
let panelRegistration: Subscription | undefined

/** The window of the panel registered in this page, once known. */
let registeredWindowId: number | undefined

export function getOpenWindows(): Set<number> | undefined {
  return openWindows
}

export function setOpenWindows(windows: Set<number> | undefined): void {
  openWindows = windows
}

export function getActiveHub(): SidePanelHub | undefined {
  return activeHub
}

export function setActiveHub(hub: SidePanelHub | undefined): void {
  activeHub = hub
}

export function getPanelRegistration(): Subscription | undefined {
  return panelRegistration
}

export function setPanelRegistration(
  registration: Subscription | undefined,
): void {
  panelRegistration = registration
}

export function getRegisteredWindowId(): number | undefined {
  return registeredWindowId
}

export function setRegisteredWindowId(windowId: number | undefined): void {
  registeredWindowId = windowId
}
