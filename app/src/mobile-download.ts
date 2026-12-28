import type { InjectionKey } from 'vue'

export interface AndroidDownload {
  begin(options: { name: string; mime: string }): Promise<{ id: string }>
  append(options: { id: string; data: string }): Promise<void>
  finish(options: { id: string }): Promise<void>
  cancel(options: { id: string }): Promise<void>
}
export const androidDownloadKey: InjectionKey<AndroidDownload> = Symbol('android-download')

// Android WebView cannot hand a renderer-local blob: URL to DownloadManager.
// Keep authorization in the WebView. Only bytes cross the native bridge.
export async function saveAndroidDownload(bridge: AndroidDownload, response: Response, name: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  const { id } = await bridge.begin({ name: name.split(/[\\/]/).pop() || 'download', mime })
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    signal.throwIfAborted()
    reader = response.body?.getReader()
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      for (let i = 0; i < value.length; i += 192 * 1024) {
        signal.throwIfAborted()
        const chunk = value.subarray(i, i + 192 * 1024)
        let binary = ''
        for (let j = 0; j < chunk.length; j += 8192) binary += String.fromCharCode(...chunk.subarray(j, j + 8192))
        await bridge.append({ id, data: btoa(binary) })
      }
    }
    signal.throwIfAborted()
    await bridge.finish({ id })
  } catch (error) {
    void reader?.cancel().catch(() => {})
    await bridge.cancel({ id }).catch(() => {})
    throw error
  } finally { reader?.releaseLock() }
}
