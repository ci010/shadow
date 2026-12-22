import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { copyUserProfile, type ProfileCopyReport, type ProfileSource } from './profile-copy.ts'
import { validateManagedBrowser, validateManagedExecutable, type ManagedBrowserName } from './managed-browsers.ts'
import { markCopyClosed } from '../permissions/copies.ts'
import { attachmentTarget } from './session-browsers.ts'

export interface ManagedChromeChoice extends ProfileSource { browser: ManagedBrowserName; executablePath: string }
export interface ManagedChromeProcess {
  readonly exited: boolean
  stop(): Promise<void>
}
export interface SharedChromeRuntime {
  copyOperations?: Parameters<typeof copyUserProfile>[3]
  validateExecutable(path: string, browser: ManagedBrowserName, userDataDir: string): Promise<void>
  validateImportedExecutable?(path: string, browser: ManagedBrowserName): Promise<void>
  launch(executable: string, args: string[]): ManagedChromeProcess
  endpoint(directory: string, process: ManagedChromeProcess, signal: AbortSignal): Promise<string>
}

export function browserProcessArguments(directory: string, profile: string): string[] {
  return ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${directory}`, `--profile-directory=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-extensions', 'about:blank']
}

/** An error after spawn (notably kill failure) is NOT proof of process exit. */
export function superviseChromeChild(child: ChildProcess): ManagedChromeProcess {
  let exited = false
  const failure = Promise.withResolvers<void>()
  void failure.promise.catch(() => {})
  const done = new Promise<void>(resolve => {
    child.on('error', () => {
      if (child.pid === undefined) { exited = true; resolve() } // failed spawn, no process
      else failure.reject(new Error('Managed browser process operation failed; exit is unconfirmed.'))
    })
    child.once('exit', () => { exited = true; resolve() })
  })
  return {
    get exited() { return exited },
    async stop() {
      if (exited) return
      if (!child.kill()) throw new Error('Managed browser termination failed; exit is unconfirmed.')
      const timeout = new AbortController()
      try {
        await Promise.race([done, failure.promise, delay(5000, undefined, { signal: timeout.signal }).then(() => {
          if (!exited) throw new Error('Managed browser did not exit; refusing another launch.')
        })])
      } finally { timeout.abort() }
    },
  }
}

export const nativeChromeRuntime: SharedChromeRuntime = {
  validateExecutable: validateManagedBrowser,
  validateImportedExecutable: validateManagedExecutable,
  launch(executable, args) {
    return superviseChromeChild(spawn(executable, args, { stdio: 'ignore', windowsHide: false, shell: false }))
  },  async endpoint(directory, process, signal) {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      if (process.exited) throw new Error('Managed browser exited before CDP was ready.')
      try {
        const [port, path] = (await readFile(join(directory, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/)
        if (/^[0-9]+$/.test(port) && Number(port) > 0 && Number(port) <= 65535 && /^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(path)) {
          return `ws://127.0.0.1:${port}${path}`
        }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read managed CDP endpoint.') }
      await delay(100, undefined, { signal })
    }
    throw new Error('Managed browser CDP startup timed out.')
  },
}

/** One manager per Project runtime, NOT per session and never global across Projects.
 * Sessions own adapters only. A stopped child can restart against its existing copy;
 * each new runtime gets a fresh unique directory and never overwrites old copies.
 */
export class SharedChrome {
  private choice?: ManagedChromeChoice
  private report?: ProfileCopyReport
  private directory?: string
  private process?: ManagedChromeProcess
  private endpoint?: string
  private pending?: Promise<string>
  private lifetime = new AbortController()
  private stopping?: Promise<void>
  private closed = false
  private importedIdentity?: string
  private initializeImported?: (endpoint: string, signal: AbortSignal) => Promise<void>
  private importFailure = false

  /** Browser-owned verified artifact only; source paths never become launch paths. */
  async adoptImported(choice: ManagedChromeChoice, identity: string, directory: string, report: ProfileCopyReport,
    initialize: (endpoint: string, signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (this.choice || this.pending || this.directory || this.lifetime.signal.aborted) throw new Error('Project browser already selected')
    if (this.runtime.validateImportedExecutable) await this.runtime.validateImportedExecutable(choice.executablePath, choice.browser)
    else await this.runtime.validateExecutable(choice.executablePath, choice.browser, choice.userDataDir)
    if (!(await stat(choice.executablePath)).isFile()) throw new Error('Chosen executable unavailable')
    signal.throwIfAborted()
    if (this.choice || this.pending || this.directory || this.lifetime.signal.aborted) throw new Error('Project browser already selected')
    this.choice = { ...choice }
    this.directory = directory
    this.report = structuredClone(report)
    this.importedIdentity = identity
    this.initializeImported = initialize
  }

  importedSource(): string | undefined { return this.importedIdentity }

  initializationState(): 'initializing' | 'failed' | 'ready' | 'selected' {
    if (this.importFailure) return 'failed'
    if (this.pending) return 'initializing'
    return this.endpoint && this.process && !this.process.exited ? 'ready' : 'selected'
  }

  constructor(private readonly storage: string, private readonly runtime: SharedChromeRuntime = nativeChromeRuntime) {}

  selectedChoice(): ManagedChromeChoice | undefined { return this.choice ? { ...this.choice } : undefined }

  copyReport(): ProfileCopyReport | undefined { return this.report ? structuredClone(this.report) : undefined }

  ensure(choice: ManagedChromeChoice, requestSignal?: AbortSignal): Promise<string> {
    requestSignal?.throwIfAborted()
    if (this.lifetime.signal.aborted) return Promise.reject(new Error('Project browser manager is closed.'))
    if (!isAbsolute(choice.executablePath) || !isAbsolute(choice.userDataDir) || !/^(Default|Profile [0-9]+)$/.test(choice.profileDirectory)) {
      return Promise.reject(new Error('Managed browser requires explicit absolute executable/root paths and Default or Profile N.'))
    }
    if (this.choice && (this.choice.browser !== choice.browser || this.choice.executablePath !== choice.executablePath || this.choice.userDataDir !== choice.userDataDir || this.choice.profileDirectory !== choice.profileDirectory)) {
      return Promise.reject(new Error('This Project already selected another shared profile/browser. Do not replace it while sessions may be using it; use the existing choice or a separate Project.'))
    }
    this.choice ??= { ...choice }
    if (this.pending) return this.pending
    this.pending = this.start(this.choice, requestSignal).catch(error => {
      if (!this.directory && !this.process) this.choice = undefined
      throw error
    }).finally(() => { this.pending = undefined })
    return this.pending
  }

  private async start(choice: ManagedChromeChoice, requestSignal?: AbortSignal): Promise<string> {
    const signal = requestSignal ? AbortSignal.any([this.lifetime.signal, requestSignal]) : this.lifetime.signal
    if (this.process && !this.process.exited) {
      if (this.endpoint) return this.endpoint
      throw new Error('Managed browser is still running without a usable endpoint; no replacement was launched.')
    }
    this.endpoint = undefined
    if (this.importFailure) throw new Error('Storage import outcome is uncertain; refusing automatic replay or connection.')
    if (!this.directory) {
      // Validate the executable before copying; never inspect a default/personal profile.
      await this.runtime.validateExecutable(choice.executablePath, choice.browser, choice.userDataDir)
      if (!(await stat(choice.executablePath)).isFile()) throw new Error('Chosen browser executable is not a file.')
      await mkdir(this.storage, { recursive: true, mode: 0o700 })
      const container = await mkdtemp(join(await realpath(this.storage), 'browser-'))
      const directory = join(container, 'User Data')
      this.report = await copyUserProfile(choice, directory, signal, this.runtime.copyOperations)
      this.directory = directory
    }
    signal.throwIfAborted()
    // Only our copy, and only after our previous child is confirmed exited.
    await rm(join(this.directory, 'DevToolsActivePort'), { force: true })
    signal.throwIfAborted()
    this.process = this.runtime.launch(choice.executablePath, browserProcessArguments(this.directory, choice.profileDirectory))
    try {
      const endpoint = await this.runtime.endpoint(this.directory, this.process, signal)
      signal.throwIfAborted()
      attachmentTarget(endpoint) // enforce loopback even at the injectable process boundary
      if (this.initializeImported) {
        const initialize = this.initializeImported
        this.initializeImported = undefined
        this.importFailure = true // includes cancellation and partial/unknown API outcomes
        await initialize(endpoint, signal)
        signal.throwIfAborted()
        this.importFailure = false
      }
      this.endpoint = endpoint
      return endpoint
    } catch (error) {
      await this.process.stop()
      throw error
    }
  }

  /** Child last-binding release; no copy retirement or reassignment. */
  async suspend(): Promise<void> {
    await this.pending?.catch(() => {})
    await this.process?.stop()
    if (this.process && !this.process.exited) throw new Error('Managed browser exit is unconfirmed.')
    this.endpoint = undefined
    this.process = undefined
  }

  /** Permanently release this copy. A subsequent grant starts a new generation. */
  revoke(): Promise<void> {
    if (this.stopping) return this.stopping
    this.lifetime.abort(new Error('Project browser manager closed.'))
    this.stopping = this.release().finally(() => { this.stopping = undefined })
    return this.stopping
  }

  private async release(): Promise<void> {
    await this.pending?.catch(() => {})
    await this.process?.stop()
    if (this.process && !this.process.exited) throw new Error('Managed browser exit is unconfirmed.')
    if (this.directory && !this.importedIdentity) await markCopyClosed(this.storage, this.directory)
    this.process = this.endpoint = this.choice = this.directory = this.report = undefined
    this.initializeImported = this.importedIdentity = undefined
    this.importFailure = false
    if (!this.closed) this.lifetime = new AbortController()
  }

  shutdown(): Promise<void> {
    this.closed = true
    return this.revoke()
  }
}
