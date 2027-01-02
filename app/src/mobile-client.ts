import { loopbackOrigin, phoneAppOrigin, phonePeer, phoneTarget, type PhonePath, type PhoneTarget, type ShadowIroh } from './mobile-iroh.ts'
import { isLanHttpHost } from '../../src/shared/lan-http.ts'
import { clearHistoryImages } from './history-image.ts'
import { createMainProfiles, mainLimit } from './mobile-mains.ts'
import { mobileResourcePath, validateResourceTicket } from './mobile-ticket.ts'
import { t } from './i18n.ts'
import { ref, type InjectionKey } from 'vue'

export type MobileCredentials = {
  origin: string
  appOrigin?: string
  target?: PhoneTarget
  peerId?: string
  allowLanHttp?: boolean
  accessToken: string
} & ({ version: 1; expiresAt: string } | { version: 2; expiresAt: null })
export interface CredentialStore {
  get(): Promise<{ value: string | null }>
  set(options: { value: string }): Promise<void>
  remove(): Promise<void>
}
export function mobileBootTarget(mode: string, native: boolean): 'native' | 'unavailable' | 'standard' {
  return mode === 'mobile' ? native ? 'native' : 'unavailable' : 'standard'
}
export function validateMainOrigin(value: string, allowLanHttp = false): string {
  const trimmed = value.trim()
  let url: URL
  try { url = new URL(trimmed) } catch { throw new Error(t('Enter a complete HTTPS Main address, such as https://shadow.example.com.')) }
  if ((url.protocol !== 'https:' && !(allowLanHttp && url.protocol === 'http:' && isLanHttpHost(url.hostname))) || !url.hostname || url.username || url.password ||
    url.pathname !== '/' || url.search || url.hash || /[\\?#]/.test(trimmed) ||
    !/^https?:\/\/[^/]+\/?$/i.test(trimmed)) {
    throw new Error(t('Use an HTTPS origin only, or explicitly enable LAN HTTP with a private/loopback numeric IP; no username, password, path, query, or fragment.'))
  }
  return url.origin
}
function validExpiry(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > Date.now()
}
function validAuthorization(data: { version?: unknown; expiresAt?: unknown }): boolean {
  return (data.version === 2 && data.expiresAt === null)
    || (data.version === 1 && validExpiry(data.expiresAt))
}
export function parseMobileCredentials(value: string): MobileCredentials {
  const data = JSON.parse(value)
  if (data && ('target' in data || 'peerId' in data)) {
    if (data.version !== 2 || data.expiresAt !== null || !phoneTarget(data.target) || !phonePeer(data.peerId) ||
        typeof data.accessToken !== 'string' || !/^[\x21-\x7e]{16,4096}$/.test(data.accessToken)) throw new Error(t('Saved mobile credentials are invalid or expired. Pair this device again.'))
    // No loopback port from storage or a remote response is ever authoritative.
    return { version: 2, expiresAt: null, target: data.target, peerId: data.peerId, accessToken: data.accessToken, origin: '' }
  }
  if (!data || !validAuthorization(data) || typeof data.origin !== 'string' ||
    validateMainOrigin(data.origin, data.allowLanHttp === true) !== data.origin || typeof data.accessToken !== 'string' ||
    !/^[\x21-\x7e]{16,4096}$/.test(data.accessToken)) {
    throw new Error(t('Saved mobile credentials are invalid or expired. Pair this device again.'))
  }
  return { version: data.version, origin: data.origin, ...(data.allowLanHttp === true ? { allowLanHttp: true } : {}), accessToken: data.accessToken, expiresAt: data.expiresAt }
}

export function isMobileBusinessPath(path: string, method = 'GET'): boolean {
  if (/%(?:2f|5c|2e)/i.test(path) || path.includes('\\')) return false
  const local = path.replace(/^\/projects\/[^/]+(?=\/)/, '')
  if (/^\/api\/live(?:\/|$)/.test(local)) return path === '/api/live/ws' && method.toUpperCase() === 'POST'
  if (method.toUpperCase() === 'GET' && (
    /^\/(?:host\/)?v1\/query(?:\/|$)/.test(local) || path === '/nodes/v1'
  )) return true
  if (/^\/(?:local|cluster|pair|nodes|devices)(?:\/|$)/.test(local) ||
    /^\/api\/(?:local|cluster|pair|nodes|devices|agent-types)(?:\/|$)/.test(local)) return false
  return /^\/api(?:\/|$)/.test(local)
}

type LiveTicketFailure = 'ticket-denied' | 'ticket-unsupported'

export function createMobileFetch(options: {
  fetch: typeof fetch
  credentials: () => MobileCredentials | undefined
  webviewOrigin: string
  signal: () => AbortSignal
  unauthorized: (reason?: LiveTicketFailure) => void | Promise<void>
  resourceTicket?: (path: string, signal: AbortSignal) => Promise<unknown>
}): typeof fetch {
  return async (input, init) => {
    const original = input instanceof Request ? input.url : String(input)
    const url = new URL(original, options.webviewOrigin)
    const webview = new URL(options.webviewOrigin)
    const credentials = options.credentials()
    const local = url.protocol === webview.protocol && url.host === webview.host
    const remote = !!credentials && (url.origin === credentials.origin || url.origin === credentials.appOrigin)
    const ticket = url.pathname === '/api/live/ws'
    if (ticket && ((!local && !remote) || url.search || url.hash || url.username || url.password)) {
      throw new Error(t('This operation is not available to the mobile client.'))
    }
    if (url.protocol === 'blob:' && url.origin === webview.origin) {
      // Local viewer exports are not Main APIs. Never forward credentials.
      return options.fetch(url, { signal: init?.signal, credentials: 'omit', redirect: 'error' })
    }
    if (!local && !remote) {
      // Tool-returned URLs are not Main APIs and never inherit Main authorization.
      const request = new Request(input instanceof Request ? input : url, init)
      const headers = new Headers(request.headers)
      if (credentials && headers.get('authorization') === `Bearer ${credentials.accessToken}`) headers.delete('authorization')
      return options.fetch(new Request(request, { headers, credentials: 'omit', redirect: 'error' }))
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    if (!isMobileBusinessPath(url.pathname, method)) throw new Error(t('This operation is not available to the mobile client.'))
    if (!credentials || options.signal().aborted) throw new Error(t('Connect to Main before continuing.'))
    if (credentials.version === 1 && Date.parse(credentials.expiresAt) <= Date.now()) {
      options.unauthorized()
      throw new Error(t('Your mobile session expired. Pair this device again.'))
    }
    const target = new URL(url.pathname + url.search, credentials.origin)
    const request = new Request(input instanceof Request ? input : target, init)
    if (ticket && request.body) throw new Error(t('This operation is not available to the mobile client.'))
    const headers = new Headers(request.headers)
    const signal = AbortSignal.any([request.signal, options.signal()])
    if (target.searchParams.has('ticket')) {
      // Scoped reads and bearer authentication are mutually exclusive on Main.
      // Never upgrade a rejected ticket to the broader session credential.
      const path = mobileResourcePath(target.href, credentials.origin)
      if (!path || !['GET', 'HEAD'].includes(request.method) || target.searchParams.getAll('ticket').length !== 1
        || !target.searchParams.get('ticket') || url.username || url.password || url.hash) {
        throw new Error(t('This operation is not available to the mobile client.'))
      }
      headers.delete('authorization')
      const read = (href: string) => options.fetch(new Request(href, {
        method: request.method, headers, signal, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      }))
      const first = await read(target.href)
      signal.throwIfAborted()
      if (first.status !== 401 || !options.resourceTicket) return first
      let renewed: string
      try {
        const result = await options.resourceTicket(path, signal)
        signal.throwIfAborted()
        renewed = validateResourceTicket(result, path, credentials.origin, !!credentials.target).url
      } catch {
        signal.throwIfAborted()
        return first
      }
      void first.body?.cancel().catch(() => {})
      const second = await read(renewed)
      signal.throwIfAborted()
      return second
    }
    headers.set('authorization', `Bearer ${credentials.accessToken}`)
    // Chromium requires HTTP/2 for ReadableStream uploads, even JSON bodies
    // rewrapped through Request. Buffer before forwarding to LAN HTTP/1.1.
    const body = request.body ? await request.blob() : undefined
    const response = await options.fetch(new Request(target, {
      method: request.method, headers, body, credentials: 'omit', redirect: 'error', signal,
      ...(ticket ? { cache: 'no-store' } : {}),
    }))
    // A late response from a suspended session must not revoke its successor.
    signal.throwIfAborted()
    if (ticket && (response.status === 404 || response.status === 405)) {
      await options.unauthorized('ticket-unsupported')
    } else if (response.status === 401) {
      await options.unauthorized(ticket ? 'ticket-denied' : undefined)
    }
    return response
  }
}

export function createMobileSession(store: CredentialStore, request: typeof fetch, bridge?: ShadowIroh,
  cleanup?: { removeOffline(grant: MobileCredentials): Promise<void>; resetNavigation(): void }) {
  const profiles = createMainProfiles(store, parseMobileCredentials)
  const currentMain = ref('')
  let adding = false
  let matching = false
  const preference = 'shadow.mobile.iroh.cellularFallback'
  const cellularFallback = ref(false)
  if (bridge) {
    try { cellularFallback.value = localStorage.getItem(preference) === 'on' } catch { /* Default off. */ }
  }
  const usingCellular = ref(false)
  let pendingCellular = false
  let nextCellular = false
  let retryCellularAfter = 0
  const path = ref<PhonePath>()
  let routeTimer: ReturnType<typeof setTimeout> | undefined
  const view = ref<'loading' | 'choosing' | 'pairing' | 'connected' | 'paused' | 'error'>('loading')
  const origin = ref('')
  const error = ref('')
  const resourceError = ref('')
  const busy = ref(false)
  // Keep the in-memory workbench for a paired Iroh phone or an open picker.
  // This is not authorization: every resume must validate before revealing it.
  const preserveChat = ref(false)
  let filePicker: symbol | undefined
  let credentials: MobileCredentials | undefined
  let lifetime = new AbortController()
  let operation: AbortController | undefined
  let generation = 0
  const retrying = ref(false)
  // The read-only offline viewer is available only after the pinned bridge
  // succeeded and session verification hit a transient transport failure.
  const offlineAllowed = ref(false)
  let confirmingOffline = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = 1000
  let expiryTimer: ReturnType<typeof setTimeout> | undefined
  let active = true
  let disposed = false
  let storeQueue: Promise<unknown> = Promise.resolve()
  const persist = (work: () => Promise<void>) => {
    const next = storeQueue.then(work, work)
    storeQueue = next.catch(() => {})
    return next
  }
  let nativeQueue: Promise<unknown> = Promise.resolve()
  function native<T>(work: () => Promise<T>) {
    const next = nativeQueue.then(work, work)
    nativeQueue = next.catch(() => {})
    return next
  }
  function closeBridge() {
    if (bridge && path.value) void native(() => bridge.close()).catch(() => {})
    usingCellular.value = pendingCellular = nextCellular = false
    path.value = undefined
  }
  function save(current: MobileCredentials, name?: string) {
    return persist(async () => {
      if (!current.target) return store.set({ value: JSON.stringify(current) })
      const old = await profiles.save(current, name)
      if (old && old.accessToken !== current.accessToken) await cleanup?.removeOffline(old).catch(() => {})
    })
  }
  async function openBridge(target: PhoneTarget, signal: AbortSignal, expectedPeer?: string, cellular = false) {
    if (!bridge || !phoneTarget(target)) throw new Error()
    path.value = 'connecting'
    const result = await native(() => {
      signal.throwIfAborted()
      return bridge.open({ target, create: expectedPeer === undefined, ...(cellular ? { cellular: true } : {}) })
    })
    signal.throwIfAborted()
    if (!loopbackOrigin(result.origin) || !phonePeer(result.peerId) || (expectedPeer && result.peerId !== expectedPeer)) throw new Error()
    if (result.cellular && !cellular) throw new Error()
    usingCellular.value = result.cellular === true
    origin.value = result.origin
    return result.peerId
  }
  function stop() {
    clearHistoryImages()
    generation++
    operation?.abort()
    operation = undefined
    lifetime.abort()
    clearTimeout(expiryTimer)
    clearTimeout(routeTimer)
    clearTimeout(retryTimer)
    retryTimer = undefined
    retrying.value = false
    busy.value = false
  }
  function clearPicker() { filePicker = undefined; preserveChat.value = false }
  function fail(message: string) {
    if (usingCellular.value || pendingCellular) closeBridge()
    offlineAllowed.value = false; clearPicker(); error.value = message; view.value = 'error'
  }
  async function remove() {
    offlineAllowed.value = false
    const previous = credentials
    credentials = undefined
    currentMain.value = ''
    try {
      await persist(async () => {
        await profiles.remove(previous?.target?.endpointId)
        // Removing the final native credential already clears all offline data.
        if (previous?.target && profiles.mains.value.length) await cleanup?.removeOffline(previous)
      })
    }
    catch { fail(t('Could not clear credentials from secure storage. Retry disconnect before using this device again.')); return false }
    return true
  }
  async function loseAuth() {
    closeBridge()
    clearPicker()
    stop()
    const id = generation
    busy.value = true
    view.value = 'pairing'
    error.value = t('Your session expired or was revoked. Generate a new one-use code on Main and pair again.')
    cleanup?.resetNavigation()
    await remove()
    if (id === generation) busy.value = false
  }
  function begin(timeout = 15_000) {
    stop()
    const id = generation
    operation = new AbortController()
    busy.value = true
    error.value = ''
    return { id, signal: AbortSignal.any([operation.signal, AbortSignal.timeout(timeout)]) }
  }
  async function json(path: string, init: RequestInit, token?: string) {
    const headers = new Headers(init.headers)
    headers.set('content-type', 'application/json')
    if (token) headers.set('authorization', `Bearer ${token}`)
    return request(new URL(path, origin.value), { ...init, headers, credentials: 'omit', redirect: 'error', cache: 'no-store' })
  }
  // A business route can reject one resource while the pairing is still valid.
  // Probe once per active generation, without tearing down the chat on a transient
  // failure. Only Main's session endpoint can confirm a remote revocation.
  let verification: { id: number; promise: Promise<void> } | undefined
  function verifyDenial() {
    const current = credentials
    const id = generation
    if (!current || !active || disposed) return
    if (verification?.id === id) return verification.promise
    const owner = lifetime.signal.aborted ? operation?.signal : lifetime.signal
    if (!owner || owner.aborted) return
    const signal = AbortSignal.any([owner, AbortSignal.timeout(10_000)])
    const promise = json('/mobile/v1/session', { method: 'GET', signal }, current.accessToken).then(async result => {
      void result.body?.cancel().catch(() => {})
      if (result.status === 401 && !signal.aborted && id === generation && current === credentials) await loseAuth()
    }, () => { /* Offline or timeout is not proof of revocation. */ }).finally(() => {
      if (verification?.id === id) verification = undefined
    })
    verification = { id, promise }
    return promise
  }
  // Route discovery is best effort. Never replace a pin with a different Main,
  // and never let a late background response resurrect a removed grant.
  async function syncRoute(current: MobileCredentials, signal: AbortSignal) {
    if (!bridge || !current.target) return
    const pinned = current.target.endpointId
    try {
      const response = await json('/mobile/v1/iroh/target', { signal }, current.accessToken)
      signal.throwIfAborted()
      if (response.status === 401) { await verifyDenial(); return }
      if (response.ok) {
        const target: unknown = await response.json()
        signal.throwIfAborted()
        if (phoneTarget(target) && target.endpointId === pinned) {
          if (usingCellular.value && !target.relayUrl) {
            // Authenticated withdrawal takes effect even if secure storage fails.
            current.target = target
            closeBridge()
            void save(current).catch(() => {})
            void refresh()
            return
          }
          if (JSON.stringify(target) !== JSON.stringify(current.target)) {
            const next = { ...current, target }
            await save(next)
            signal.throwIfAborted()
            current.target = target
          }
          await native(() => { signal.throwIfAborted(); return bridge.update({ target }) })
        }
      }
    } catch { /* Retry with the last pinned routes while foregrounded. */ }
    if (signal.aborted) {
      if (signal.reason?.name === 'TimeoutError' && current === credentials && active) path.value = 'offline'
      return
    }
    try {
      const status = await bridge.status()
      if (!signal.aborted) path.value = ['direct', 'relay', 'connecting'].includes(status.path) ? status.path : 'offline'
    } catch { if (!signal.aborted) path.value = 'offline' }
  }
  function scheduleSync(immediate = false) {
    const session = lifetime.signal
    const sync = async () => {
      if (!credentials || session.aborted) return
      await syncRoute(credentials, AbortSignal.any([session, AbortSignal.timeout(10_000)]))
      if (session.aborted) return
      if (!immediate && path.value === 'offline' && cellularFallback.value && credentials.target?.relayUrl && !filePicker) {
        // Confirm an actual session failure before changing networks. A
        // direct connection remains usable even when the relay is down.
        preserveChat.value = true
        void refresh()
      } else scheduleSync()
    }
    if (immediate) void sync()
    else routeTimer = setTimeout(sync, 20_000)
  }
  function connected(refreshRoute = false) {
    if (!active || disposed || !credentials) return
    offlineAllowed.value = false
    lifetime = new AbortController()
    resourceError.value = ''
    preserveChat.value = false
    view.value = 'connected'
    if (credentials.target) scheduleSync(refreshRoute)
    if (credentials.version === 1) expiryTimer = setTimeout(() => { void loseAuth() }, Math.min(2_147_483_647, Date.parse(credentials.expiresAt) - Date.now()))
  }
  function unsupportedMain() {
    fail(t('Main returned an invalid session response. Check that Main supports this mobile client.'))
  }
  // Retry only foreground grant verification. The timer and the online event
  // compete for the same pending attempt; begin() consumes it synchronously.
  function online() {
    if (retryTimer !== undefined && !busy.value && active && !disposed && credentials?.target) void refresh(false, true)
  }
  async function refresh(ticketDenied = false, automatic = false, matchLan = false) {
    if (!active || disposed) return
    if (!credentials) { view.value = 'pairing'; return }
    const fallback = automatic && nextCellular && cellularFallback.value && !!credentials.target?.relayUrl
    nextCellular = false
    const { id, signal } = begin(fallback ? 30_000 : 15_000)
    if (!automatic) { retryDelay = 1000; offlineAllowed.value = false; matching = matchLan }
    retrying.value = automatic
    let transient = false
    view.value = 'loading'
    try {
      if (credentials.target) {
        if (!fallback && matching && !filePicker && bridge && profiles.mains.value.length > 1) {
          const local = await profiles.local(bridge, currentMain.value)
          if (id !== generation) return
          if (!local) {
            // Discovery cannot decide which remote workspace the user wants.
            // Stop the previous tunnel and leave no active grant for retries.
            switchTo()
            view.value = 'choosing'
            return
          }
          if (local.target!.endpointId !== currentMain.value) switchTo(local)
        }
        credentials.origin = ''
        credentials.appOrigin ??= await phoneAppOrigin(credentials.target)
        if (id !== generation) return
        pendingCellular = fallback
        if (fallback) retryCellularAfter = performance.now() + 60_000
        await openBridge(credentials.target, signal, credentials.peerId, fallback)
        if (id !== generation) return
        pendingCellular = false
        credentials.origin = origin.value
      }
      // Native open, identity checks, secure storage and protocol errors are
      // not connectivity failures. Never replay a rejected live ticket.
      transient = !!credentials.target && !ticketDenied
      const response = await json('/mobile/v1/session', { signal }, credentials.accessToken)
      if (id !== generation) return
      if (response.status === 401) { await loseAuth(); return }
      if (!response.ok) {
        transient = transient && [408, 502, 503, 504].includes(response.status)
        throw new Error()
      }
      // A network change can interrupt the body after the 200 headers. Retry
      // transport failures only; complete but invalid JSON is a protocol error.
      const body = await response.text()
      transient = false
      const data = JSON.parse(body)
      if (id !== generation) return
      // Older Main versions can reject the new route with 401 even though
      // the grant is valid. Do not remount and loop, or rewrite secure storage.
      if (ticketDenied || data.authenticated !== true || !validAuthorization(data)) {
        unsupportedMain(); return
      }
      if (credentials.target) {
        if (data.version !== 2) { unsupportedMain(); return }
        retryCellularAfter = 0
        if (profiles.preferred() !== credentials.target.endpointId) {
          await save(credentials)
          if (id !== generation) return
        }
        // Once the pinned bridge and grant have been verified, fetching new
        // route hints need not add another network round trip to warm resume.
        if (preserveChat.value) { connected(true); return }
        await syncRoute(credentials, signal)
      } else {
        credentials = parseMobileCredentials(JSON.stringify({ ...credentials, version: data.version, expiresAt: data.expiresAt }))
        await save(credentials)
      }
      if (id === generation) connected()
    } catch {
      if (id !== generation) return
      if (fallback && (pendingCellular || usingCellular.value)) {
        // A failed mobile path must not hold a metered network indefinitely.
        closeBridge()
        if (credentials?.target) credentials.origin = ''
      }
      if (transient) {
        nextCellular = !fallback && cellularFallback.value && !!credentials?.target?.relayUrl &&
          !filePicker && performance.now() >= retryCellularAfter
        offlineAllowed.value = true
        path.value = 'offline'
        retryTimer = setTimeout(online, retryDelay)
        retryDelay = Math.min(30_000, retryDelay * 2)
        // Leave a retained draft inaccessible behind the error screen. Only
        // an authenticated retry can reveal it; never retry a picker action.
        if (filePicker) clearPicker()
        error.value = t('Main is unreachable. Retrying the encrypted connection automatically.')
        view.value = 'error'
      } else fail(credentials?.target ? t('Encrypted connection unavailable. Check Main and retry, or disconnect this phone.') : t('Could not verify the connection or save it securely. Check Main, HTTPS, and device secure storage, then retry.'))
    } finally {
      if (id === generation) { busy.value = false; retrying.value = false }
    }
  }
  function setCellularFallback(enabled: boolean) {
    if (!active || disposed || !bridge || !credentials?.target?.relayUrl || enabled === cellularFallback.value) return
    cellularFallback.value = enabled
    try { localStorage.setItem(preference, enabled ? 'on' : 'off') } catch { /* Session only. */ }
    if (!enabled) {
      nextCellular = false
      if (usingCellular.value || pendingCellular) {
        closeBridge()
        void refresh()
      }
    } else if (retryTimer !== undefined && !busy.value) {
      nextCellular = !!credentials.origin
      retryCellularAfter = 0
      online()
    }
  }
  const lostListener = bridge?.addListener?.('cellularLost', ({ origin: lost }) => {
    if (disposed || !usingCellular.value || lost !== origin.value) return
    closeBridge()
    if (active && credentials?.target) void refresh()
  }).catch(() => undefined)
  function canSwitch() {
    return active && !disposed && !confirmingOffline && !filePicker &&
      (!busy.value || view.value === 'loading' && !!credentials?.target)
  }
  // Stop the old workbench before changing its binding. A switch is not a
  // disconnect: never DELETE the departing grant or reuse its loopback port.
  function switchTo(next?: MobileCredentials) {
    clearPicker()
    closeBridge()
    offlineAllowed.value = false
    view.value = 'loading'
    origin.value = ''
    if (next) next.origin = ''
    credentials = next
    retryCellularAfter = 0
    currentMain.value = next?.target?.endpointId ?? ''
    cleanup?.resetNavigation()
  }
  async function addMain() {
    if (!canSwitch() || !bridge || (!credentials?.target && view.value !== 'choosing') || profiles.mains.value.length >= mainLimit) return
    stop()
    adding = true
    switchTo()
    error.value = ''
    view.value = 'pairing'
  }
  async function selectMain(endpointId: string) {
    const next = profiles.get(endpointId)
    if (!next || !canSwitch()) return
    adding = false
    if (currentMain.value !== endpointId) {
      stop()
      switchTo(next)
    }
    await refresh()
  }
  async function pair(endpoint: string | PhoneTarget, code: string, allowLanHttp = false, name?: string) {
    if (busy.value || disposed || !active || credentials) return
    if ((typeof endpoint === 'string' && profiles.mains.value.length) ||
        (typeof endpoint !== 'string' && !profiles.canAdd(endpoint.endpointId))) {
      error.value = t('Encrypted pairing failed. Check Main, join the same LAN and use a new invitation.')
      return
    }
    const { id, signal } = begin()
    view.value = 'pairing'
    try {
      const existing = profiles.preferred()
      const peerId = typeof endpoint === 'string' ? undefined : await openBridge(endpoint, signal, existing ? profiles.get(existing)?.peerId : undefined)
      if (id !== generation) return
      if (typeof endpoint === 'string') origin.value = validateMainOrigin(endpoint, allowLanHttp)
      if (!/^(?:[a-f\d]+-)*[a-f\d]+$/i.test(code.trim()) || code.trim().replaceAll('-', '').length !== 24) {
        throw new Error(t('Enter the 24-character one-use pairing code generated on Main.'))
      }
      const response = await json('/mobile/v1/pair', { method: 'POST', body: JSON.stringify({ code: code.trim() }), signal })
      if (id !== generation) return
      if (!response.ok) throw new Error(response.status === 401 || response.status === 400
        ? t('This code is invalid, expired, or already used. Generate a new code on Main.')
        : t('Main could not pair this device. Check the connection and try a new code.'))
      let next: MobileCredentials
      try {
        const data = await response.json()
        const grant = { version: data.version, expiresAt: data.expiresAt, accessToken: data.accessToken }
        next = parseMobileCredentials(JSON.stringify(peerId ? { ...grant, target: endpoint, peerId } : { ...grant, origin: origin.value, allowLanHttp }))
        next.origin = origin.value
        if (next.target) next.appOrigin = await phoneAppOrigin(next.target)
      } catch { throw new Error(t('Main returned an invalid pairing response. Check that Main supports this mobile client, then generate a new code.')) }
      if (id !== generation) return
      try { await save(next, name) }
      catch {
        // A background transition may have closed this tunnel and opened a
        // different Main while secure storage was pending. Never cross grants.
        if (id !== generation || next.origin !== origin.value) return
        void json('/mobile/v1/session', { method: 'DELETE', signal: AbortSignal.timeout(5000) }, next.accessToken).catch(() => {})
        throw new Error(t('Could not save credentials in device secure storage. Nothing was saved in browser storage. Retry with a new code.'))
      }
      if (id !== generation) return
      adding = false
      credentials = next
      currentMain.value = next.target?.endpointId ?? ''
      if (next.target) await syncRoute(next, signal)
      if (id === generation) connected()
    } catch (cause) {
      if (id === generation && typeof endpoint !== 'string') {
        closeBridge()
        error.value = bridge ? t('Encrypted pairing failed. Check Main, join the same LAN and use a new invitation.') : t('Encrypted phone invitations require the Android app with Iroh support.')
      } else if (id === generation) error.value = cause instanceof Error && !(cause instanceof TypeError) ? cause.message : t('Could not reach Main securely. Check its HTTPS address and connection, then try a new code.')
    } finally { if (id === generation) busy.value = false }
  }
  async function load() {
    if (disposed || !active) return
    const { id } = begin()
    view.value = 'loading'
    try {
      await storeQueue
      const saved = await store.get()
      if (id !== generation) return
      if (!saved.value) { view.value = 'pairing'; return }
      // Invalid legacy credentials expire as before. A malformed collection
      // instead fails closed without silently erasing unrelated grants.
      credentials = profiles.read(saved.value)
      if (!credentials) { await loseAuth(); return }
      origin.value = credentials.origin
      currentMain.value = credentials.target?.endpointId ?? ''
      await refresh(false, false, true)
    } catch { if (id === generation) fail(t('Device secure storage is unavailable. Unlock the device and retry. Browser storage is never used for credentials.')) }
    finally { if (id === generation) busy.value = false }
  }
  async function disconnect() {
    // A failed secure read is not evidence that the device has no profiles.
    if (!credentials && (view.value !== 'pairing' || profiles.mains.value.length)) return
    clearPicker()
    const previous = credentials
    stop()
    const id = generation
    view.value = 'loading'
    busy.value = true
    const cleared = await remove()
    if (id !== generation) return
    let revoked = !previous
    if (previous?.origin) {
      try {
        const response = await request(new URL('/mobile/v1/session', previous.origin), {
          method: 'DELETE', headers: { authorization: `Bearer ${previous.accessToken}` },
          credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000),
        })
        revoked = response.ok || response.status === 401
      } catch { /* Local removal still disconnects this client. */ }
    }
    if (id !== generation) return
    closeBridge()
    cleanup?.resetNavigation()
    busy.value = false
    if (cleared) {
      view.value = 'pairing'
      error.value = revoked ? '' : t('Disconnected on this device. Main was unreachable, so remote revocation was not confirmed. Revoke the mobile session on Main.')
    }
  }
  async function confirmOffline<T>(read: () => Promise<T>) {
    if (disposed || !active || confirmingOffline || !offlineAllowed.value || !credentials?.target || view.value !== 'error') return
    const grant = credentials
    confirmingOffline = true
    clearTimeout(retryTimer)
    retryTimer = undefined
    try {
      const value = await read()
      if (!disposed && active && offlineAllowed.value && credentials === grant && view.value === 'error') return value
    } finally {
      confirmingOffline = false
      if (!disposed && active && credentials === grant && offlineAllowed.value && view.value === 'error') {
        retryTimer = setTimeout(online, retryDelay)
      }
    }
  }
  function setActive(value: boolean) {
    if (disposed || active === value) return
    active = value
    if (!value) {
      preserveChat.value = (!!credentials?.target || !!filePicker) && (view.value === 'connected' || preserveChat.value)
      if (!credentials || pendingCellular || (usingCellular.value && view.value !== 'connected')) closeBridge()
      stop(); view.value = 'paused'
    }
    // Android opens a separate Activity to verify the device credential. Let
    // that one operation finish before resuming automatic Main verification.
    else if (confirmingOffline && offlineAllowed.value) view.value = 'error'
    else if (adding && !credentials) view.value = 'pairing'
    else if (credentials) void refresh(false, false, true)
    else void load()
  }
  return {
    mains: profiles.mains, currentMain, addMain, selectMain,
    cellularFallback, usingCellular, setCellularFallback,
    view, origin, path, online, retrying, offlineAllowed, confirmOffline, supportsIroh: !!bridge, error, resourceError, busy, preserveChat, pair, load, refresh: () => refresh(), disconnect, setActive,
    beginFilePicker() {
      if (!active || disposed || view.value !== 'connected') return () => {}
      const token = filePicker = Symbol('file-picker')
      return () => { if (filePicker === token) filePicker = undefined }
    },
    credentials: () => credentials,
    signal: () => lifetime.signal,
    unauthorized(reason?: LiveTicketFailure) {
      if (!credentials || lifetime.signal.aborted) return
      if (reason === 'ticket-denied') return refresh(true)
      if (reason === 'ticket-unsupported') { stop(); unsupportedMain(); return }
      if (credentials.version === 1 && Date.parse(credentials.expiresAt) <= Date.now()) return loseAuth()
      return verifyDenial()
    },
    async resourceTicket(path: string, signal: AbortSignal) {
      if (!credentials || lifetime.signal.aborted) throw new Error(t('Connect to Main to open this resource.'))
      const authorization = lifetime.signal
      const response = await json('/mobile/v1/resource-ticket', {
        method: 'POST', body: JSON.stringify({ path }),
        signal: AbortSignal.any([signal, authorization, AbortSignal.timeout(15_000)]),
      }, credentials.accessToken)
      authorization.throwIfAborted()
      signal.throwIfAborted()
      if (response.status === 401) {
        await verifyDenial()
        authorization.throwIfAborted()
      }
      if (!response.ok) throw new Error(t('Could not authorize this resource. Retry the connection to reload it.'))
      return response.json() as Promise<unknown>
    },
    dispose() {
      disposed = true; clearPicker(); stop(); closeBridge(); credentials = undefined
      void lostListener?.then(handle => handle?.remove()).catch(() => {})
    },
  }
}
export type MobileSession = ReturnType<typeof createMobileSession>
export const mobileSessionKey: InjectionKey<MobileSession> = Symbol('mobile-session')
