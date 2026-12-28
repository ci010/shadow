import type { InjectionKey } from 'vue'

export interface ShadowUpdates {
  status(): Promise<{ version: string; automatic: boolean }>
  setAutomatic(options: { enabled: boolean }): Promise<void>
  check(): Promise<void>
}

export const mobileUpdatesKey: InjectionKey<ShadowUpdates> = Symbol('mobileUpdates')
