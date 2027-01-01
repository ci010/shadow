import { Capacitor, registerPlugin } from '@capacitor/core'
import type { ShadowIroh } from './mobile-iroh.ts'
import { App as CapacitorApp } from '@capacitor/app'
import { defineComponent, h, watch, type App as VueApp } from 'vue'
import { createResourceApp as createApp } from './stores/app.ts'
import MainApp from './App.vue'
import MobileConnection from './MobileConnection.vue'
import { mobileUpdatesKey, type ShadowUpdates } from './mobile-updates.ts'
import router from './router.ts'
import { createInstallationContextProvider } from './composables/useInstallationContext.ts'
import { createMobileClientContext } from './installation-context.ts'
import { createMobileSession, createMobileFetch, mobileBootTarget, mobileSessionKey, type CredentialStore } from './mobile-client.ts'
import { keepAliveMs } from './mobile-keepalive.ts'
import { androidDownloadKey, type AndroidDownload } from './mobile-download.ts'
import { installMobileResidency, stopMobileResidency } from './mobile-residency.ts'
import { createMobileOffline, mobileOfflineKey, type OfflineBridge } from './mobile-offline.ts'
import { createLiveClient } from './live-client.ts'
import { createLiveClientPool, liveTransportKey } from './stores/live.ts'
import { installMobileCaptureRestriction } from './io/mobile-policy.ts'
import { t, i18n, type MessageKey } from './i18n.ts'
import LanguageSelector from './components/LanguageSelector.vue'

export async function startMobileClient() {
  let mounted: VueApp | undefined
  const unavailable = (message: MessageKey) => {
    mounted?.unmount()
    mounted = createApp(defineComponent({
      setup: () => () => h('main', { role: 'alert', style: 'padding:32px;color:var(--c-text);background:var(--c-bg-card);min-height:100dvh' }, [
        h(LanguageSelector), h('h1', t('Mobile client unavailable')), h('p', t(message)),
      ]),
    }))
    mounted.use(i18n).mount('#app')
  }
  if (mobileBootTarget('mobile', Capacitor.isNativePlatform()) !== 'native') {
    unavailable('Install the Android or iOS client to connect securely to Main. This mobile build cannot run as a browser or desktop administrator.')
    return () => mounted?.unmount()
  }
  const originalFetch = globalThis.fetch
  const restoreCapture = installMobileCaptureRestriction()
  const bridge = Capacitor.isPluginAvailable?.('ShadowIroh') ? registerPlugin<ShadowIroh>('ShadowIroh') : undefined
  let offline: ReturnType<typeof createMobileOffline> | undefined
  const session = createMobileSession(registerPlugin<CredentialStore>('ShadowCredentials'), originalFetch.bind(globalThis), bridge, {
    async removeOffline(grant) { await offline?.remove(grant) },
    resetNavigation() {
      // Never open an old host's project/session route against the new Main.
      void router.replace('/chat')
    },
  })
  const updates = Capacitor.isPluginAvailable?.('ShadowUpdates') ? registerPlugin<ShadowUpdates>('ShadowUpdates') : undefined
  const stopResidency = installMobileResidency(session, bridge)
  offline = bridge && Capacitor.isPluginAvailable?.('ShadowOffline')
    ? createMobileOffline(session, registerPlugin<OfflineBridge>('ShadowOffline')) : undefined
  const adapter = createMobileFetch({
    fetch: originalFetch.bind(globalThis), credentials: session.credentials,
    webviewOrigin: `${location.protocol}//${location.host}`, signal: session.signal, unauthorized: session.unauthorized,
    resourceTicket: session.resourceTicket,
  })
  globalThis.fetch = adapter
  const removeGuard = router.beforeEach(to => to.name === 'nodes' ? { name: 'chat', params: { projectId: 'default' } } : true)
  const root = document.querySelector('#app')!
  const chatRoot = document.createElement('div')
  const connectionRoot = document.createElement('div')
  chatRoot.style.height = '100%'
  root.replaceChildren(chatRoot, connectionRoot)
  // A mobile root has exactly one authorized host. The shared client still
  // owns tickets, retries and subscriptions; the root owns its lifetime.
  const mountChat = () => {
    const { origin, appOrigin = origin, accessToken } = session.credentials()!
    let client: ReturnType<typeof createLiveClient> | undefined
    const pool = createLiveClientPool((host, options) => {
      if (host !== appOrigin) throw new Error(t('This operation is not available to the mobile client.'))
      client = createLiveClient(origin, {
        ...options, replayAfterPark: !!session.credentials()?.target,
        onParkLost: () => stopMobileResidency(session),
      })
      if (session.signal().aborted) client.suspend()
      return client
    })
    const app = createApp(MainApp).use(router).use(createInstallationContextProvider(createMobileClientContext(appOrigin)))
    app.provide(liveTransportKey, pool)
    if (updates) app.provide(mobileUpdatesKey, updates)
    if (Capacitor.isPluginAvailable?.('ShadowDownload')) {
      app.provide(androidDownloadKey, registerPlugin<AndroidDownload>('ShadowDownload'))
    }
    if (offline && session.credentials()?.target) app.provide(mobileOfflineKey, offline)
    app.onUnmount(() => pool.dispose())
    app.use(i18n).provide(mobileSessionKey, session).mount(chatRoot)
    return {
      matches: () => {
        const current = session.credentials()
        // During verification the loopback origin is deliberately empty.
        // Retain only the same grant, logical scope and verified native port.
        // A new port requires new WS and protected resource clients.
        return current?.accessToken === accessToken && (current.appOrigin ?? current.origin) === appOrigin &&
          (session.view.value !== 'connected' || current.origin === origin)
      },
      suspend: (keepSocket: boolean) => {
        if (client) client.suspend(keepSocket, keepAliveMs.value)
        else stopMobileResidency(session)
      },
      resume: () => client?.resume(),
      unmount: () => app.unmount(),
    }
  }
  let chat: ReturnType<typeof mountChat> | undefined
  let connection: VueApp | undefined
  // Vue teleports (popovers/previews) live outside chatRoot. Hide those too
  // during retained suspension so they cannot expose or operate the old chat.
  const suspendedStyle = document.createElement('style')
  suspendedStyle.textContent = 'body[data-mobile-chat-suspended] > :not(#app) { display: none !important; }'
  document.head.append(suspendedStyle)
  const clearViews = () => {
    delete document.body.dataset.mobileChatSuspended
    suspendedStyle.remove()
    chat?.unmount(); chat = undefined
    connection?.unmount(); connection = undefined
  }
  function showConnection() {
    if (connection) return
    connection = createApp(MobileConnection, { session })
    if (offline) connection.provide(mobileOfflineKey, offline)
    if (updates) connection.provide(mobileUpdatesKey, updates)
    connection.use(i18n).provide(mobileSessionKey, session).mount(connectionRoot)
  }
  const stopView = watch([session.view, session.currentMain], ([view]) => {
    const connected = view === 'connected'
    if (chat && (!chat.matches() || (!connected && !session.preserveChat.value))) {
      chat.unmount(); chat = undefined
    }
    const retained = !connected && !!chat
    const warm = retained && !!session.credentials()?.target
    // Preserve layout (in particular the virtual list's scroll anchor), not
    // access. Don't expose the chat or its teleports before revalidation.
    chatRoot.hidden = !connected && !warm
    chatRoot.inert = !connected
    chatRoot.style.visibility = warm ? 'hidden' : ''
    chatRoot.style.opacity = warm ? '0' : ''
    connectionRoot.style.cssText = warm ? 'position:fixed;inset:0;overflow:auto' : ''
    if (retained) document.body.dataset.mobileChatSuspended = ''
    else delete document.body.dataset.mobileChatSuspended
    if (connected) {
      connection?.unmount(); connection = undefined
      if (chat) chat.resume()
      else chat = mountChat()
      return
    }
    chat?.suspend(warm && (view === 'paused' || view === 'loading'))
    showConnection()
  }, { immediate: true, flush: 'sync' })
  window.addEventListener('online', session.online)
  const stop = () => {
    window.removeEventListener('online', session.online)
    stopView(); clearViews(); stopResidency(); offline?.dispose()
  }
  let removeListener: (() => Promise<void>) | undefined
  try {
    const listener = await CapacitorApp.addListener('appStateChange', ({ isActive }) => session.setActive(isActive))
    removeListener = () => listener.remove()
    const state = await CapacitorApp.getState()
    if (state.isActive) await session.load()
    else session.setActive(false)
  } catch {
    session.dispose()
    stop()
    void removeListener?.().catch(() => {})
    removeListener = undefined
    removeGuard()
    if (globalThis.fetch === adapter) globalThis.fetch = originalFetch
    restoreCapture()
    unavailable('Native app lifecycle support is unavailable. Reinstall the native client; no browser fallback was enabled.')
  }
  return () => {
    stop()
    mounted?.unmount()
    session.dispose()
    void removeListener?.().catch(() => {})
    restoreCapture()
    removeGuard()
    if (globalThis.fetch === adapter) globalThis.fetch = originalFetch
  }
}
