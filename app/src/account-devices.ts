import { computed, onScopeDispose, ref, shallowRef } from 'vue'

type Role = '' | 'main' | 'child'
type IdentityAction = (action: string, data?: Record<string, unknown>) => Promise<unknown>
type Named = { id: string; label: string }
type Device = Named & { current: boolean; kind: 'browser' | 'main' | 'child' }
type Status = { user: string; hasRecovery: boolean; devices: Device[]; webOrigin?: string; childAvailable?: boolean }
type Panel = { kind: 'add' | 'rotate' | 'expired' } | { kind: 'review'; device: Named; code: string }
  | { kind: 'unlink'; device: Device } | { kind: 'recovery'; value: string } | { kind: 'offer'; value: string; expiresAt: number }

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' }
function text(value: unknown): value is string { return typeof value === 'string' && !!value.trim() }
function named(value: unknown): value is Named { return record(value) && text(value.id) && text(value.label) }
function validStatus(value: unknown, user: string): value is Status {
  return record(value) && value.user === user && typeof value.hasRecovery === 'boolean'
    && (value.childAvailable === undefined || typeof value.childAvailable === 'boolean')
    && (value.webOrigin == null || typeof value.webOrigin === 'string') && Array.isArray(value.devices)
    && value.devices.every((d: unknown) => record(d) && typeof d.current === 'boolean'
      && (d.kind === 'browser' || d.kind === 'main' || d.kind === 'child') && named(d))
}

export function useAccountDevices(action: IdentityAction, user: string, role: Role, origin: string) {
  const status = shallowRef<Status>()
  const panel = shallowRef<Panel>()
  const busy = ref(false)
  const error = ref<'lookup' | 'request'>()
  const approved = ref(false)
  const detached = ref(false)
  const code = ref('')
  const digits = computed(() => code.value.replace(/[\s-]/g, ''))
  const browserUrl = computed(() => role ? status.value?.webOrigin : origin)
  const canReview = computed(() => !!browserUrl.value && /^[0-9]{8}$/.test(digits.value))
  let expiry: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  function clear() {
    clearTimeout(expiry)
    panel.value = undefined
    code.value = ''
    error.value = undefined
  }
  onScopeDispose(() => { disposed = true; clear() })
  async function run(operation: () => Promise<void>, failure: 'lookup' | 'request' = 'request') {
    if (disposed || busy.value || detached.value) return
    busy.value = true
    error.value = undefined
    approved.value = false
    try { await operation() } catch { error.value = failure } finally { busy.value = false }
  }
  async function refresh() {
    const result = await action('status')
    if (!validStatus(result, user)) throw new Error('Invalid account status')
    status.value = result
  }
  function open(next: Panel) {
    if (busy.value || detached.value || panel.value || !status.value) return
    if (next.kind === 'unlink' && next.device.kind === 'main') return
    error.value = undefined
    approved.value = false
    panel.value = next
  }
  function lookup() {
    if (panel.value?.kind !== 'add' || !canReview.value) return
    const submitted = digits.value
    return run(async () => {
      const device = await action('lookup', { code: submitted })
      if (!named(device)) throw new Error('Invalid device')
      if (!disposed) panel.value = { kind: 'review', device, code: submitted }
    }, 'lookup')
  }
  function confirm() {
    const current = panel.value
    if (!current) return
    return run(async () => {
      if (current.kind === 'rotate') {
        const result = await action('rotateRecovery', {})
        if (!record(result) || !text(result.recovery)) throw new Error('Invalid recovery code')
        if (disposed) return
        status.value = { ...status.value!, hasRecovery: true }
        panel.value = { kind: 'recovery', value: result.recovery }
      } else if (current.kind === 'review' || current.kind === 'unlink') {
        const approving = current.kind === 'review'
        await action(approving ? 'approve' : 'revoke', { id: current.device.id })
        clear()
        if (disposed) return
        if (current.kind === 'unlink' && current.device.current) {
          detached.value = current.device.kind === 'child'
          status.value = undefined
          return
        }
        approved.value = approving
        if (!approving && status.value) status.value = { ...status.value, devices: status.value.devices.filter(d => d.id !== current.device.id) }
        await refresh()
      }
    })
  }
  function offer() {
    if (panel.value?.kind !== 'add' && panel.value?.kind !== 'expired') return
    return run(async () => {
      const result = await action('childOffer')
      if (!record(result) || !text(result.invitation) || !text(result.expiresAt)) throw new Error('Invalid invitation')
      if (disposed) return
      const expiresAt = Date.parse(result.expiresAt)
      if (!(expiresAt > Date.now())) throw new Error('Invalid expiry')
      panel.value = { kind: 'offer', value: result.invitation, expiresAt }
      expiry = setTimeout(() => { panel.value = { kind: 'expired' } }, expiresAt - Date.now())
    })
  }
  return { status, panel, busy, error, approved, detached, code, canReview, browserUrl, open, lookup, confirm, offer,
    close: () => { if (!busy.value) clear() }, load: () => run(refresh), logout: () => run(async () => { if (!role) await action('logout') }) }
}
