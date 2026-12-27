import { inject, onUnmounted, ref, watch } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { ClientReport } from '../../../src/runtime/client-diagnostics-wire.ts'
import { apiUrl, hostBase, projectBase } from '../api-url.ts'
import { createRecorder, diagnosticScope, endpoint, removePending, savedReports, saveReport, sendReport } from '../client-diagnostics.ts'
import { observeHttp } from '../frontend-network-log.ts'
import { mobileSessionKey } from '../mobile-client.ts'
import { useInstallationContext } from './useInstallationContext.ts'
import { useLiveClientPool } from './useLiveClient.ts'

export function useClientDiagnostics(projectId: () => string | undefined) {
  const installation = useInstallationContext()
  const session = inject(mobileSessionKey, null)
  const pool = useLiveClientPool()
  const platform = session ? Capacitor.getPlatform?.() : window.shadowDesktop ? 'desktop' : 'web'
  const state = ref<'idle' | 'sending' | 'queued' | 'sent' | 'failed'>('idle')
  const id = ref('')
  const exported = ref<'idle' | 'copied' | 'failed'>('idle')
  const canQueue = ref(false)
  let submit: (() => void) | undefined
  let download: (() => void) | undefined
  let selectHttp: Parameters<typeof observeHttp>[1] | undefined
  const stopHttp = observeHttp(window, url => selectHttp?.(url))
  onUnmounted(stopHttp)

  watch([projectId, installation, () => session?.view.value], ([project, context, view], _, cleanup) => {
    state.value = 'idle'
    exported.value = 'idle'
    id.value = ''
    canQueue.value = false
    if (!project || (session && view !== 'connected')) return
    const credentials = session?.credentials()
    const base = context.apiBase
    let recorder: ReturnType<typeof createRecorder>
    let root: URL
    let saveFault: ReturnType<typeof setTimeout> | undefined
    function retainIncident() {
      saveFault ??= setTimeout(() => { saveFault = undefined; checkpoint() }, 1_000)
    }
    try {
      root = apiUrl(projectBase(base, project), '/api/')
      recorder = createRecorder(platform === 'ios' || platform === 'android' || platform === 'desktop' ? platform : 'web', navigator.userAgent, retainIncident)
      if (navigator.onLine === false) recorder.record('lifecycle', 'offline')
    } catch { return }
    const controller = new AbortController()
    const { signal } = controller
    const active = () => !signal.aborted && (!session || (session.credentials() === credentials && !session.signal().aborted))
    let scope: string | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = 5_000
    let busy = false
    let ready = false
    function checkpoint() {
      if (!scope) return
      try { saveReport(scope, 'recent', recorder.report()) } catch { /* storage is optional */ }
    }
    async function send(manual = false) {
      if (!ready || busy || !active()) return
      clearTimeout(retry)
      busy = true
      try {
        let queued: ClientReport | undefined
        if (scope) {
          try { queued = savedReports(scope).pending } catch { canQueue.value = false }
        }
        if (!manual && !queued) {
          if (state.value === 'queued') state.value = 'failed'
          return
        }
        const report = queued ?? recorder.report()
        id.value = report.id
        if (!queued && scope && canQueue.value) {
          try { if (saveReport(scope, 'pending', report)) queued = report } catch { canQueue.value = false }
        }
        state.value = 'sending'
        const result = await sendReport(base, project!, report, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
          .catch(() => 'retry' as const)
        if (!active()) return
        if (result === 'retry' && queued) {
          state.value = 'queued'
          retry = setTimeout(() => void send(), delay)
          delay = Math.min(120_000, delay * 2)
          return
        }
        if (queued && scope) removePending(scope, queued.id)
        state.value = result === 'sent' ? 'sent' : 'failed'
      } catch { if (active()) state.value = 'failed' }
      finally { busy = false }
    }
    function recover() { if (state.value === 'queued') void send() }
    const host = hostBase(base)
    const stopLive = pool.observeHost(base, ({ phase }) => {
      recorder.record('live', phase === 'idle' ? 'stop' : phase === 'live' ? 'connected' : phase)
      if (phase === 'live') recover()
    })
    const stopSamples = pool.observeSamples?.((source, sample) => {
      if (source === host && ('failure' in sample || sample.projectId === project)) recorder.live(sample)
    })
    const hostApi = apiUrl(host, '/api/').pathname
    selectHttp = url => {
      if (url.origin !== root.origin || !(url.pathname.startsWith(root.pathname) || url.pathname.startsWith(hostApi)) ||
        url.pathname.endsWith(endpoint) || url.pathname.includes('/frontend-log')) return
      return (...args) => { if (active()) recorder.http(...args) }
    }
    window.addEventListener('online', () => { recorder.record('lifecycle', 'online'); recover() }, { signal })
    window.addEventListener('offline', () => recorder.record('lifecycle', 'offline'), { signal })
    window.addEventListener('pagehide', () => { recorder.record('lifecycle', 'unload'); checkpoint() }, { signal })
    window.addEventListener('pageshow', () => { recorder.record('lifecycle', 'load'); recover() }, { signal })
    document.addEventListener('visibilitychange', () => {
      recorder.record('lifecycle', document.hidden ? 'hidden' : 'visible')
      if (document.hidden) checkpoint()
      else recover()
    }, { signal })
    window.addEventListener('error', () => recorder.record('error', 'exception'), { signal })
    window.addEventListener('unhandledrejection', () => recorder.record('error', 'rejection'), { signal })
    void diagnosticScope(context, project, credentials).catch(() => undefined).then(value => {
      if (!active()) return
      scope = value
      if (scope) {
        try {
          const { pending, recent } = savedReports(scope)
          recorder.restore(recent, pending)
          canQueue.value = true
          if (pending) { id.value = pending.id; state.value = 'queued' }
        } catch { /* manual submission only */ }
      }
      ready = true
      recover()
    })
    submit = () => { if (!ready) state.value = 'failed'; else void send(true) }
    download = async () => {
      try {
        const report = recorder.report()
        const json = JSON.stringify(report, null, 2)
        if (session) {
          await navigator.clipboard.writeText(json)
          if (active()) exported.value = 'copied'
        } else {
          const anchor = document.createElement('a')
          anchor.download = `shadow-${report.id}.json`
          anchor.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
          try { anchor.click() } finally { setTimeout(() => URL.revokeObjectURL(anchor.href), 10_000) }
        }
      } catch { if (active()) exported.value = 'failed' }
    }
    cleanup(() => {
      controller.abort()
      clearTimeout(retry)
      clearTimeout(saveFault)
      stopSamples?.()
      stopLive()
      selectHttp = submit = download = undefined
      recorder.record('lifecycle', 'stop')
      checkpoint()
    })
  }, { immediate: true, flush: 'sync' })
  return { state, id, canQueue, exported, copy: !!session,
    send() { if (submit) submit(); else state.value = 'failed' },
    exportLocal() { if (download) download(); else exported.value = 'failed' } }
}
