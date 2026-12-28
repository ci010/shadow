import type { InjectionKey } from 'vue'
import type { DownloadSink } from './download-transfer.ts'

export interface AndroidDownload {
  begin(options: { name: string; mime: string }): Promise<{ id: string }>
  append(options: { id: string; data: string }): Promise<void>
  finish(options: { id: string }): Promise<void>
  cancel(options: { id: string }): Promise<void>
}
export const androidDownloadKey: InjectionKey<AndroidDownload> = Symbol('android-download')

// WebView retains authorization. Only bytes cross the native bridge.
export async function androidSink(bridge: AndroidDownload, name: string, mime: string, signal: AbortSignal): Promise<DownloadSink> {
  signal.throwIfAborted()
  const { id } = await bridge.begin({ name: name.split(/[\\/]/).pop() || 'download', mime })
  return {
    async append(value) {
      for (let i = 0; i < value.length; i += 192 * 1024) {
        signal.throwIfAborted()
        const chunk = value.subarray(i, i + 192 * 1024)
        let binary = ''
        for (let j = 0; j < chunk.length; j += 8192) binary += String.fromCharCode(...chunk.subarray(j, j + 8192))
        await bridge.append({ id, data: btoa(binary) })
      }
    },
    async finish() { await bridge.finish({ id }); return 'saved' },
    cancel: () => bridge.cancel({ id }),
  }
}
