export const DOWNLOAD_CHANNEL = 'shadow:downloads'
export const MAX_CHUNK = 4 * 1024 * 1024

/** Await each append for disk backpressure; cancel on fetch failure or abort. */
export interface ShadowDownloads {
  begin(name: string): Promise<string>
  append(id: string, data: Uint8Array): Promise<void>
  finish(id: string): Promise<void>
  cancel(id: string): Promise<void>
  reveal(id: string): Promise<void>
}

export function createDownloadsApi(ipc: { invoke(channel: string, ...args: unknown[]): Promise<unknown> }): ShadowDownloads {
  const invoke = (action: string, ...args: unknown[]) => ipc.invoke(DOWNLOAD_CHANNEL, action, ...args)
  return Object.freeze({
    async begin(name: string) { return await invoke('begin', name) as string },
    async append(id: string, data: Uint8Array) {
      if (!(data instanceof Uint8Array)) throw new TypeError('Expected binary download data')
      for (let offset = 0; offset < data.length; offset += MAX_CHUNK) {
        // Structured clone includes the entire backing buffer, even for a short view.
        await invoke('append', id, data.slice(offset, offset + MAX_CHUNK))
      }
    },
    async finish(id: string) { await invoke('finish', id) },
    async cancel(id: string) { await invoke('cancel', id) },
    async reveal(id: string) { await invoke('reveal', id) },
  })
}
