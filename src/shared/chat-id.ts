export const CHAT_TOKEN_PATTERN = /^[a-z0-9]{12}$/

export function createChatToken(): string {
  const crypto = globalThis.crypto
  if (typeof crypto?.getRandomValues !== 'function') {
    throw new Error('Secure random number generation is unavailable. Use a browser with Web Crypto support.')
  }
  const bytes = new Uint8Array(16)
  let token = ''
  for (;;) {
    crypto.getRandomValues(bytes)
    for (const byte of bytes) {
      // Only use complete groups of 36 so every base-36 digit is equally likely.
      if (byte >= 252) continue
      token += (byte % 36).toString(36)
      if (token.length === 12) return token
    }
  }
}
