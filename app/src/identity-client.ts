import { desktopTeam, team } from './team.ts'
import { apiUrl } from './api-url.ts'

async function post(action: string, data: object) {
  const url = desktopTeam.role ? apiUrl(desktopTeam.base, `/api/team/account/${action}`) : `/identity/${action}`
  const result = await fetch(url, { method: 'POST', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(15000) })
  if (!result.ok) throw new Error('Account action failed')
  return result.json()
}

// Use the portal's non-exportable browser key. Never mint a replacement key here.
async function browserKey(remove = false) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('shadow-device-v1', 1)
    request.onupgradeneeded = () => request.transaction?.abort()
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    return await new Promise<CryptoKeyPair>((resolve, reject) => {
      const tx = db.transaction('keys', remove ? 'readwrite' : 'readonly')
      const store = tx.objectStore('keys'), get = store.get('device')
      if (remove) store.delete('device')
      tx.oncomplete = () => get.result ? resolve(get.result) : reject(new Error('Device not linked'))
      tx.onabort = () => reject(tx.error)
    })
  } finally { db.close() }
}

export async function identityAction(action: string, data: Record<string, unknown> = {}) {
  if (!team.user || !/^[a-zA-Z]+$/.test(action)) throw new Error('Missing member')
  if (action === 'admit' && (desktopTeam.role !== 'main' || typeof data.user !== 'string' || !team.portalUsers.includes(data.user))) {
    throw new Error('Not a pending portal account')
  }
  if (desktopTeam.role || ['lookup', 'status'].includes(action)) return post(action, data)
  let result
  if (action === 'logout') {
    localStorage.setItem('shadow.identity.loggedOut', '1')
    result = await post('logout', {})
  } else {
    const pair = await browserKey()
    const encode = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
    const key = encode(await crypto.subtle.exportKey('raw', pair.publicKey))
    const { challenge } = await post('challenge', {})
    const message = JSON.stringify(['shadow-device-v1', location.origin, action, challenge, data])
    const signature = encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(message)))
    result = await post(action, { key, challenge, data, signature })
    if (action !== 'revoke' || !result.current) return result
    await browserKey(true).catch(() => {})
  }
  location.replace('/account')
  return result
}
