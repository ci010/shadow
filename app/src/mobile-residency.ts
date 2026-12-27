import { ref, watch } from 'vue'
import type { MobileSession } from './mobile-client.ts'
import type { ShadowIroh } from './mobile-iroh.ts'
import { keepAliveMs } from './mobile-keepalive.ts'

// Session-scoped consent, never persisted. Only a direct switch action may
// start a service; neither resume nor a duration change can restart it.
function controller(session: MobileSession, bridge: ShadowIroh) {
  const active = ref(false), pending = ref(false), failed = ref(false)
  let version = 0
  const connected = () => session.view.value === 'connected' && !!session.credentials()?.target
  function stopped() {
    version++
    active.value = pending.value = false
  }
  async function stop() {
    stopped()
    const id = version
    pending.value = true
    try { await bridge.stopResidency!() }
    catch { if (version === id) failed.value = true }
    finally { if (version === id) pending.value = false }
  }
  async function check(start = false) {
    if (!connected() || pending.value || (start && !keepAliveMs.value)) return
    const id = ++version
    pending.value = true
    failed.value = false
    try {
      // Do not start if native stop actions could leave a stale checked switch.
      if (start && !await listener) throw new Error()
      if (id !== version || !connected()) return
      const state = await (start ? bridge.startResidency!({ ms: keepAliveMs.value }) : bridge.residency!())
      if (id !== version) return
      active.value = state.active === true
      failed.value = start && !active.value
    } catch {
      if (id !== version) return
      failed.value = true
      void stop()
    } finally { if (id === version) pending.value = false }
  }
  const listener = bridge.addListener?.('residencyStopped', stopped).catch(() => undefined)
  const unwatch = watch(session.view, view => {
    if (connected()) void check()
    else if (view !== 'paused' && view !== 'loading') void stop()
  }, { immediate: true, flush: 'sync' })
  const limits = watch(keepAliveMs, async ms => {
    if (!ms || pending.value) return stop()
    if (!active.value) return
    try { await bridge.limitResidency!({ ms }) }
    catch { failed.value = true; void stop() }
  }, { flush: 'sync' })
  return {
    active, pending, failed, stop,
    toggle: () => active.value ? stop() : check(true),
    dispose() {
      unwatch(); limits(); void stop()
      void listener?.then(handle => handle?.remove()).catch(() => {})
    },
  }
}

const controllers = new WeakMap<MobileSession, ReturnType<typeof controller>>()
export function mobileResidency(session: MobileSession) { return controllers.get(session) }
export function stopMobileResidency(session: MobileSession) { void mobileResidency(session)?.stop() }
export function installMobileResidency(session: MobileSession, bridge?: ShadowIroh): () => void {
  if (!bridge?.startResidency || !bridge.stopResidency || !bridge.residency || !bridge.limitResidency) return () => {}
  const state = controller(session, bridge)
  controllers.set(session, state)
  return () => { controllers.delete(session); state.dispose() }
}
