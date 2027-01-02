import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { projectBase } from '../api-url.ts'
import { audioStatusResource } from '../audio-status-resource.ts'
import { createFoldersClient, type FolderRecord } from '../folders-client.ts'
import { createChatRequestControl, type ChatRequestControl } from '../chat-request-control.ts'
import { i18n, t } from '../i18n.ts'
import { readProjectModelCatalog } from '../project-settings.ts'
import { modelDisplayName, modelAccountLabel } from '../model-selection.ts'
import { realtimeClient, type RealtimeBinding, type RealtimeMode, type RealtimeProposal, type RealtimeSnapshot } from '../realtime-client.ts'
import { realtimeRoute, startRealtimeMic } from '../realtime-mic.ts'
import type { ProjectRecord } from '../projects.ts'
import { useLiveClientPool } from './useLiveClient.ts'
import { useYieldRequest } from '../yield-requests.ts'

export interface AssistantProps {
  projects: ProjectRecord[]; apiBase: string; currentProjectId: string; active: boolean; hostVisible: boolean
}
const blank = (): RealtimeSnapshot => ({ busy: false, stage: 'idle', sessions: [], history: [] })
const message = (e: unknown) => e instanceof Error ? e.message : t('Please try again.')

export function useRealtimeAssistant(props: AssistantProps, open: (project: string, session: string) => void, show: () => void, indicator: (text: string) => void) {
  const pool = useLiveClientPool()
  const bridge = window.shadowDesktop?.realtime
  const project = ref(''), folder = ref(''), model = ref(''), destination = ref('')
  const folders = shallowRef<FolderRecord[]>([]), models = ref<{ id: string; label: string }[]>([])
  const base = computed(() => project.value ? projectBase(props.apiBase, project.value) : '')
  const client = computed(() => realtimeClient(base.value))
  const binding = shallowRef<RealtimeBinding>()
  const state = shallowRef(blank())
  const audio = shallowRef<ReturnType<typeof realtimeRoute>>()
  const draft = ref(''), transcript = ref(''), error = ref(''), offline = ref(''), receipt = ref('')
  const mode = ref<RealtimeMode>('assistant'), pending = shallowRef<RealtimeProposal>()
  const opening = ref(false), posting = ref(false), settings = ref(false)
  const listening = ref(false), acquiring = ref(false), level = ref(0), consent = ref(false), floating = ref(false)
  const control = shallowRef<ChatRequestControl>()
  const selected = computed(() => folders.value.find(item => item.id === folder.value))
  const device = computed(() => {
    const item = selected.value
    return item?.kind === 'remote' ? `Child · ${item.workdir.displayName || item.workdir.nodeId}` : 'Main'
  })
  const waiting = computed(() => state.value.stage === 'waiting')
  const busy = computed(() => posting.value || state.value.busy || !!control.value)
  const locked = computed(() => busy.value || opening.value || listening.value || acquiring.value || !!pending.value || consent.value)
  const watching = computed(() => props.hostVisible && (props.active || floating.value))
  const ask = useYieldRequest(() => ({ apiBase: base.value, sessionId: binding.value?.sessionId ?? '',
    active: watching.value, stage: state.value.stage, canAnswer: props.active }))
  const question = computed(() => ask.request.value?.questions?.[0])
  const tasks = computed(() => state.value.sessions.filter(item => item.busy).length)
  const phase = computed<'error' | 'waiting' | 'acting' | 'thinking' | 'listening' | 'idle'>(() => error.value || offline.value ? 'error' : waiting.value || pending.value ? 'waiting'
    : state.value.stage === 'tool' ? 'acting' : busy.value ? 'thinking' : listening.value ? 'listening' : 'idle')
  const phaseLabel = computed(() => {
    if (opening.value) return t('Connecting…')
    if (acquiring.value) return t('Waiting for microphone…')
    switch (phase.value) {
      case 'error': return t('Needs attention')
      case 'waiting': return t('Waiting for confirmation')
      case 'acting': return t('Operating the desktop')
      case 'thinking': return mode.value === 'forward' ? t('Forwarding…') : t('Working on it')
      case 'listening': return t('Listening')
      default: return t('Ready when you are')
    }
  })
  const targetTitle = (id?: string) => id ? state.value.sessions.find(item => item.sessionId === id)?.title ?? id : t('New conversation')
  let stopped = false, setup: AbortController | undefined, reading: AbortController | undefined, mic: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastInput: { requestId: string; text: string; cancelled?: boolean } | undefined
  let guides = Promise.resolve()
  let popoutVersion = 0

  function pause() {
    mic?.abort(); mic = undefined; listening.value = acquiring.value = consent.value = false; level.value = 0
  }
  function stop() {
    pause()
    pending.value = undefined
    // Keep the request identity until settlement: Stop can race a device effect.
    if (lastInput) lastInput.cancelled = true
    const job = control.value
    if (job) void job.stop().then(() => { if (job === control.value) { if (job.state.error) error.value = job.state.error; void sync() } })
  }
  function abortRead() { clearTimeout(timer); reading?.abort(); reading = undefined }
  function clearScope() {
    setup?.abort(); abortRead(); stop(); hideBar(); control.value = undefined; lastInput = undefined
    binding.value = undefined; state.value = blank(); posting.value = opening.value = false
    transcript.value = receipt.value = destination.value = offline.value = error.value = ''
    mode.value = 'assistant'
  }
  async function connect(nextModel = '') {
    clearScope()
    if (!base.value) return
    setup = new AbortController()
    const signal = setup.signal
    opening.value = true
    try {
      const hub = await client.value.open(folder.value, nextModel, signal)
      if (signal.aborted) return
      const node = selected.value?.kind === 'remote' ? selected.value.workdir.nodeId : 'local'
      if (hub.target !== node || (folder.value && !selected.value)) throw new Error(t('Desktop target changed. Turn off and select again.'))
      model.value = hub.model; binding.value = hub
      await sync()
    } catch (cause) { if (!signal.aborted) error.value = message(cause) }
    finally { if (!signal.aborted) opening.value = false }
  }
  watch(() => props.projects.map(p => p.id), ids => {
    if (!project.value || !ids.includes(project.value)) project.value = ids.includes(props.currentProjectId) ? props.currentProjectId : ids[0] ?? ''
  }, { immediate: true })
  watch(base, (scope, _, cleanup) => {
    clearScope(); folder.value = model.value = draft.value = ''; settings.value = false
    folders.value = []; models.value = []; audio.value = undefined
    if (!scope) return
    const ctrl = new AbortController(), { signal } = ctrl
    const resource = audioStatusResource(pool, scope)
    const updateAudio = (status: Awaited<ReturnType<typeof resource.read>> | undefined) => {
      if (signal.aborted) return
      const route = status && realtimeRoute(status)
      if (JSON.stringify(route) !== JSON.stringify(audio.value)) pause()
      audio.value = route
    }
    const off = resource.subscribe(updateAudio)
    cleanup(() => { ctrl.abort(); off(); resource.release() })
    void resource.read(signal).then(updateAudio).catch(() => updateAudio(undefined))
    void createFoldersClient(scope).list(signal).then(items => {
      if (!signal.aborted) folders.value = items.filter(item => item.kind !== 'layerfs')
    }).catch(() => { if (!signal.aborted) error.value = t('Could not load workspaces.') })
    void readProjectModelCatalog(scope, signal).then(catalog => {
      if (!signal.aborted) models.value = catalog.models.map(id => ({ id, label: [modelDisplayName(id), modelAccountLabel(id, catalog.providers)].filter(Boolean).join(' · ') }))
    }).catch(() => { if (!signal.aborted) error.value = t('Could not load models.') })
    void connect()
  }, { immediate: true, flush: 'sync' })
  function changeFolder(id: string) {
    if (locked.value || folder.value === id) return
    folder.value = id; draft.value = ''; void connect()
  }
  async function sync() {
    abortRead()
    const hub = binding.value
    if (!hub || !watching.value || stopped) return
    reading = new AbortController()
    const { signal } = reading
    try {
      const next = await client.value.status(hub.chatId, signal)
      if (signal.aborted || hub !== binding.value) return
      state.value = next; offline.value = ''
      if (!posting.value && control.value && (!next.busy || (next.requestId && next.requestId !== control.value.state.requestId))) {
        control.value.finish(); control.value = undefined
      }
      // Other windows can observe this hub but cannot acquire a cancellation
      // handle or start steering merely by mounting an already active page.
      if (next.model && next.model !== hub.model) {
        pause(); pending.value = undefined; lastInput = undefined
        model.value = next.model; binding.value = { ...hub, model: next.model }
        error.value = t('The assistant model changed. Check the model before continuing.')
        return
      }
      if (waiting.value) pause()
      if (!next.busy && next.failure && next.failure.requestId === lastInput?.requestId) {
        pause(); error.value = next.failure.message; lastInput = undefined
      }
      const plan = next.proposal
      // Bind routing decisions to our exact submitted string — never use the model
      // output, rendered history or another client's proposal as a task description.
      if (!next.busy && plan && lastInput && !lastInput.cancelled && plan.id === lastInput.requestId) {
        pause(); pending.value = { ...plan, text: lastInput.text }; lastInput = undefined
      }
    } catch (cause) {
      if (!signal.aborted) { offline.value = message(cause); pause() }
    } finally {
      if (!signal.aborted && !stopped && watching.value) timer = setTimeout(sync, offline.value ? 6000 : busy.value ? 700 : tasks.value ? 3500 : 10000)
    }
  }
  function setMode(value: RealtimeMode) {
    if (busy.value || opening.value) return
    pause(); pending.value = undefined; mode.value = value; error.value = receipt.value = transcript.value = ''
  }
  function forwardTo(id: string) {
    if (locked.value) return
    setMode('forward'); destination.value = id
  }
  function currentTurn(): string | null {
    if (pending.value || waiting.value || posting.value || offline.value || !binding.value) return null
    if (!busy.value) return ''
    const job = control.value?.state
    return job?.phase === 'active' && !job.stopping ? job.requestId ?? null : null
  }
  async function submit(text: string, spoken = false, turn: string | null = '', approved?: RealtimeProposal) {
    const hub = binding.value
    if (!hub || !text.trim() || posting.value || offline.value || waiting.value || pending.value || turn === null || turn !== currentTurn()) return
    if (text.trimStart().startsWith('/')) { error.value = t('Slash commands cannot be sent here.'); return }
    const kind = approved?.kind ?? mode.value
    const recipient = approved ? approved.sessionId : destination.value
    if (kind === 'forward' && spoken) {
      pause(); pending.value = { id: 'voice', kind: recipient ? 'instruct' : 'delegate', text, sessionId: recipient || undefined }; return
    }
    if (kind === 'desktop' && !approved && !turn && !desktopConsent.value) {
      pause(); pending.value = { id: 'screen', kind: 'desktop', text }; return
    }
    error.value = ''; receipt.value = ''
    if (turn) {
      if (mode.value !== 'desktop') { error.value = t('Chat is busy or unavailable. Speech was not sent. Try again when idle.'); return }
      const source = mic
      guides = guides.then(async () => {
        if (source?.signal.aborted || binding.value !== hub || currentTurn() !== turn) return
        await client.value.send(hub, text, true, turn)
      }).catch(cause => { if (hub === binding.value) error.value = message(cause) })
      return
    }
    abortRead(); posting.value = true; lastInput = undefined
    const job = createChatRequestControl(base.value, () => {})
    try {
      if (kind === 'forward' || kind === 'instruct' || kind === 'delegate') {
        if (kind === 'instruct' && !recipient) throw new Error(t('Choose a conversation.'))
        if (recipient && !state.value.sessions.some(row => row.sessionId === recipient)) throw new Error(t('Choose a conversation.'))
        const sent = await client.value.forward(hub.chatId, text, recipient || undefined)
        if (hub !== binding.value) return
        receipt.value = sent.sessionId
      } else {
        if (kind === 'desktop') mode.value = 'desktop'
        control.value = job; job.submitting(hub.sessionId)
        const sent = await client.value.send(hub, text, kind === 'desktop')
        job.admitted(sent.requestId)
        if (hub !== binding.value) return
        lastInput = { text, requestId: sent.requestId, cancelled: job.state.stopping }
      }
      if (!spoken && !approved && draft.value === text) draft.value = ''
    } catch (cause) {
      job.finish()
      if (hub === binding.value) { control.value = undefined; error.value = message(cause); pause() }
    } finally {
      if (hub === binding.value) { posting.value = false; void sync() }
    }
  }
  const desktopConsent = ref(false)
  watch([mode, binding], () => { desktopConsent.value = false }, { flush: 'sync' })
  function approve() {
    const plan = pending.value
    if (!plan || !props.active || busy.value || offline.value) return
    pending.value = undefined
    if (plan.kind === 'open') {
      if (plan.sessionId && state.value.sessions.some(item => item.sessionId === plan.sessionId)) open(project.value, plan.sessionId)
      return
    }
    if (plan.kind === 'desktop') { mode.value = 'desktop'; desktopConsent.value = true }
    void submit(plan.text, false, '', plan)
    if (plan.id === 'screen' && draft.value === plan.text) draft.value = ''
  }
  function toggleMic(event: MouseEvent, allow = false) {
    if (mic) { pause(); return }
    if (!event.isTrusted || !props.active || document.hidden || !document.hasFocus() || !binding.value || !audio.value || currentTurn() === null) return
    if (!allow || !consent.value) { consent.value = true; return }
    consent.value = false; error.value = ''; transcript.value = ''; acquiring.value = true
    if (mode.value === 'desktop') desktopConsent.value = true
    const owner = mic = new AbortController()
    const fail = (e: Error) => { if (mic === owner) { pause(); error.value = message(e) } }
    void startRealtimeMic({ apiBase: base.value, routeToken: audio.value.routeToken, signal: owner.signal,
      onLevel: value => { if (mic === owner) level.value = Math.min(1, Math.max(0, value)) }, getTurn: currentTurn, onError: fail,
      onText: (text, turn) => {
        if (mic !== owner || !watching.value) return
        if (/^(?:stop|停止)[。.!！?？]*$/iu.test(text.trim())) {
          // A late voice stop can always mute its own microphone, but never
          // cancel a different request that started during transcription.
          if (turn !== null && turn === currentTurn()) stop()
          else pause()
          return
        }
        if (turn === null || turn !== currentTurn()) return
        transcript.value = text; void submit(text, true, turn)
      },
    }).then(() => { if (mic === owner) { acquiring.value = false; listening.value = true } }, fail)
  }
  function blur() { if (!floating.value) pause() }
  function visibility() { if (document.hidden) blur() }
  function escape(event: KeyboardEvent) {
    if (event.key === 'Escape' && props.active && !event.defaultPrevented && (mic || pending.value || busy.value || consent.value)) stop()
  }
  const bar = computed(() => ({ locale: i18n.global.locale.value, phase: phase.value,
    text: (pending.value?.text || (busy.value && lastInput?.text) || (listening.value && transcript.value) || '').slice(0, 96), level: level.value, tasks: tasks.value }))
  let unsubscribe: (() => void) | undefined
  function hideBar() {
    popoutVersion++
    if (floating.value) { bridge?.hide(); floating.value = false; pause() }
  }
  async function toggleBar() {
    if (floating.value) { hideBar(); return }
    if (!bridge || !props.active) return
    const token = ++popoutVersion
    try {
      await bridge.show(bar.value)
      if (stopped || token !== popoutVersion || !props.active) { bridge.hide(); return }
      floating.value = true
    } catch (cause) { if (token === popoutVersion) error.value = message(cause) }
  }
  watch(bar, value => { if (floating.value) bridge?.update(value) })
  watch([watching, () => props.hostVisible], () => {
    if (!props.hostVisible) hideBar()
    if (!watching.value) { pause(); abortRead() } else void sync()
  })
  watch([listening, busy, waiting, phaseLabel], () => indicator(listening.value || busy.value || waiting.value ? phaseLabel.value : ''))
  onMounted(() => {
    window.addEventListener('blur', blur); window.addEventListener('keydown', escape); document.addEventListener('visibilitychange', visibility)
    unsubscribe = bridge?.onAction(action => {
      if (action === 'hide') { popoutVersion++; floating.value = false; pause() }
      else if (floating.value && action === 'stop') stop()
      else if (floating.value && action === 'open') show()
    })
  })
  onBeforeUnmount(() => {
    stopped = true; unsubscribe?.(); clearScope(); indicator('')
    window.removeEventListener('blur', blur); window.removeEventListener('keydown', escape); document.removeEventListener('visibilitychange', visibility)
  })
  return { project, folder, folders, device, model, models, binding, state, busy, locked, waiting, ask, question, tasks, phase, phaseLabel,
    mode, desktopConsent, draft, destination, transcript, receipt, pending, error, offline, audio, listening, acquiring, consent, level, settings,
    floating, canFloat: !!bridge, control, setMode, forwardTo, changeFolder, connect, sync, toggleBar, toggleMic, pause, stop, approve, submit, targetTitle }
}
