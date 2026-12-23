import { deviceScript } from './device-script.ts'

// Execute the actual browser signing path using Web Crypto. Mock only IndexedDB's
// structured-clone boundary; no browser profiles or external services.
export function testDevice(origin: string, post: (action: string, data?: Record<string, unknown>) => Promise<object>) {
  let saved: CryptoKeyPair | undefined
  const indexedDB = {
    open() {
      const request = { onsuccess: () => {}, result: {
        close() {},
        transaction() {
          const tx = { oncomplete: () => {}, objectStore: () => ({
            get() {
              const get = { result: structuredClone(saved), onsuccess: () => {} }
              queueMicrotask(() => { get.onsuccess(); tx.oncomplete() })
              return get
            },
            put(pair: CryptoKeyPair) { saved = structuredClone(pair) },
            delete() { saved = undefined },
          }) }
          return tx
        },
      } }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  }
  return new Function('post', 'location', 'indexedDB', deviceScript + '\nreturn {signed,hasDeviceKey,forgetDeviceKey,deviceKey}')(
    post, { origin }, indexedDB,
  ) as {
    signed(action: string, data?: object): Promise<Record<string, string>>
    hasDeviceKey(): Promise<boolean>
    forgetDeviceKey(): Promise<void>
    deviceKey(): Promise<CryptoKeyPair>
  }
}
