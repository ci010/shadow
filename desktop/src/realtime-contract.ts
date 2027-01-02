// Keep the shared renderer contract platform-neutral. Only the sandboxed
// preload supplies an Electron IPC implementation of these four methods.
interface RealtimeIpc {
  invoke(channel: string, state: RealtimeState): Promise<unknown>
  send(channel: string, state?: RealtimeState): void
  on(channel: string, listener: (event: unknown, action: unknown) => void): void
  removeListener(channel: string, listener: (event: unknown, action: unknown) => void): void
}

export const realtimeChannels = {
  show: 'shadow:realtime:show', update: 'shadow:realtime:update', hide: 'shadow:realtime:hide',
  state: 'shadow:realtime:state', action: 'shadow:realtime:action',
} as const
export const barArgument = '--shadow-realtime-bar'
const phases = ['idle', 'listening', 'thinking', 'acting', 'waiting', 'error'] as const
export interface RealtimeState {
  locale: 'zh-CN' | 'en'
  phase: typeof phases[number]
  text: string
  level: number
  tasks: number
}
export type RealtimeAction = 'open' | 'stop' | 'hide'
export interface DesktopRealtimeApi {
  show(state: RealtimeState): Promise<void>
  update(state: RealtimeState): void
  hide(): void
  onAction(callback: (action: RealtimeAction) => void): () => void
}

export function isRealtimeAction(value: unknown): value is RealtimeAction {
  return value === 'stop' || value === 'open' || value === 'hide'
}

export function realtimeState(value: unknown): RealtimeState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { locale, phase, text, level, tasks } = value as RealtimeState
  if ((locale !== 'zh-CN' && locale !== 'en') || !phases.includes(phase) || typeof text !== 'string'
    || !Number.isFinite(level) || !Number.isSafeInteger(tasks)) return
  return {
    locale, phase, text: text.slice(0, 96).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim(),
    level: Math.max(0, Math.min(1, level)), tasks: Math.max(0, Math.min(999, tasks)),
  }
}

export function createRealtimeApi(ipc: RealtimeIpc): DesktopRealtimeApi {
  return Object.freeze<DesktopRealtimeApi>({
    async show(input) {
      const state = realtimeState(input)
      if (!state || !navigator.userActivation.isActive) throw new TypeError('Realtime bar requires a user gesture and valid state')
      await ipc.invoke(realtimeChannels.show, state)
    },
    update(input) {
      const state = realtimeState(input)
      if (state) ipc.send(realtimeChannels.update, state)
    },
    hide() { ipc.send(realtimeChannels.hide) },
    onAction(callback) {
      if (typeof callback !== 'function') throw new TypeError('Expected an action callback')
      const receive = (_event: unknown, action: unknown) => { if (isRealtimeAction(action)) callback(action) }
      ipc.on(realtimeChannels.action, receive)
      return () => { ipc.removeListener(realtimeChannels.action, receive) }
    },
  })
}
