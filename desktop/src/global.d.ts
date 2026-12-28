import type { ShadowDesktopApi } from './ipc-contract.js'

declare global {
  interface Window {
    readonly shadowDesktop: ShadowDesktopApi
    readonly shadowDownloads: import('./downloads-contract.js').ShadowDownloads
  }
}

export {}