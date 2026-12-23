// Shared by the nonce-protected account page and a browser-crypto interoperability test.
// Keep the CryptoKey itself in IndexedDB. Never serialize/export the private key.
export const deviceScript = `
async function deviceKey(operation = 'read') {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open('shadow-device-v1', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    const fresh = operation === 'create' && await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('keys', operation === 'read' ? 'readonly' : 'readwrite');
      const store = tx.objectStore('keys');
      const get = store.get('device');
      get.onsuccess = () => {
        if (operation === 'forget') store.delete('device');
        else if (!get.result && fresh) store.put(fresh, 'device');
      };
      tx.oncomplete = () => resolve(get.result || fresh);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
async function hasDeviceKey() { return !!await deviceKey(); }
async function forgetDeviceKey() { await deviceKey('forget'); }
async function signed(action, data = {}) {
  const pair = await deviceKey(['request','enroll','recover'].includes(action) ? 'create' : 'read');
  if (!pair) throw new Error();
  const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const key = encode(await crypto.subtle.exportKey('raw', pair.publicKey));
  const { challenge } = await post('challenge');
  const message = JSON.stringify(['shadow-device-v1', location.origin, action, challenge, data]);
  const signature = encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
    pair.privateKey, new TextEncoder().encode(message)));
  return post(action, { key, challenge, data, signature });
}
`
