import { normalizeLoopbackOrigin, type RuntimeAuthorization } from './runtime-authorization.js'
import type { LocalControlFetch } from './sidecar/local-control-client.js'

interface TaskbarWindow {
  isDestroyed(): boolean
  setProgressBar(progress: number, options?: { mode: 'indeterminate' }): void
  once(event: 'closed', listener: () => void): unknown
  removeListener(event: 'closed', listener: () => void): unknown
}

interface ActivityOptions {
  fetch?: LocalControlFetch
  onError?: (message: string) => void
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Poll Main's aggregate without copying project catalogs or session details into Electron. */
export class TaskbarActivity {
  private authorization: RuntimeAuthorization | null = null
  private request: AbortController | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private working: boolean | undefined
  private disposed = false
  private lastError = ''

  constructor(private readonly window: TaskbarWindow, private readonly options: ActivityOptions = {}) {
    window.once('closed', this.dispose)
    this.display(false)
  }

  setAuthorization(authorization: RuntimeAuthorization | null): void {
    if (this.disposed) return
    if (authorization && (normalizeLoopbackOrigin(authorization.apiBase) !== authorization.apiBase || !authorization.launchToken)) {
      throw new TypeError('Taskbar activity requires authenticated loopback Main')
    }
    if (authorization?.apiBase === this.authorization?.apiBase && authorization?.launchToken === this.authorization?.launchToken) return
    this.stopRequest()
    this.authorization = authorization ? { ...authorization } : null
    this.lastError = ''
    this.display(false)
    if (this.authorization) void this.refresh()
  }

  async refresh(): Promise<void> {
    const authorization = this.authorization
    if (this.disposed || !authorization || this.request) return
    clearTimeout(this.timer)
    const controller = new AbortController()
    this.request = controller
    const timeout = setTimeout(() => controller.abort(new Error('Taskbar activity request timed out')), 5000)
    let working = false
    let error = ''
    try {
      const url = new URL('/api/taskbar-activity', authorization.apiBase)
      const response = await (this.options.fetch ?? globalThis.fetch)(url, {
        method: 'GET', cache: 'no-store', redirect: 'error',
        headers: { Accept: 'application/json', Authorization: `Bearer ${authorization.launchToken}` },
        signal: controller.signal,
      })
      if (!response.ok) {
        error = `Taskbar activity request failed (HTTP ${response.status})`
      } else if (response.headers.get('content-type')?.split(';', 1)[0]?.trim() !== 'application/json') {
        error = 'Taskbar activity response is not JSON'
      } else {
        const body: unknown = await response.json()
        if (record(body) && typeof body.working === 'boolean') working = body.working
        else error = 'Invalid taskbar activity snapshot'
      }
      if (!response.bodyUsed) await response.body?.cancel()
    } catch {
      error = 'Could not read Main activity'
    } finally {
      clearTimeout(timeout)
      if (!this.disposed && this.request === controller) {
        if (controller.signal.aborted) error = 'Taskbar activity request timed out'
        this.display(!error && working)
        if (error && error !== this.lastError) {
          (this.options.onError ?? (message => console.error('[desktop] Agent activity unavailable:', message)))(error)
        }
        this.lastError = error
        this.request = undefined
        this.timer = setTimeout(() => { void this.refresh() }, 1500)
        this.timer.unref()
      }
    }
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.stopRequest()
    this.authorization = null
    this.display(false)
    this.window.removeListener('closed', this.dispose)
  }

  private stopRequest(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.request?.abort()
    this.request = undefined
  }

  private display(working: boolean): void {
    if (this.working === working || this.window.isDestroyed()) return
    this.working = working
    if (working) this.window.setProgressBar(2, { mode: 'indeterminate' })
    else this.window.setProgressBar(-1)
  }
}
