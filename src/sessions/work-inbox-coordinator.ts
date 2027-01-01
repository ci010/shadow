import { isDeepStrictEqual } from 'node:util'
import type { WorkRecord } from '../initiatives/work-contract.ts'
import type { WorkKickoff, WorkKickoffReceipt, WorkKickoffStamp } from '../initiatives/work-kickoff.ts'
import { isWorkNoteNotification, workNotificationContent } from '../initiatives/work-notifications.ts'
import { errMsg } from '../utils/truncate.ts'
import type { DeliveryReceipt, SessionInput } from './input.ts'
import type { InputRequests } from './input-requests.ts'
import type { Session } from './session.ts'
import { physicalSessionId } from './session-identity.ts'
import type { SessionState, SessionStore } from './session-store.ts'
import type { WorkAlignment } from './work-alignment.ts'

type VerifyKickoff = (signal: AbortSignal) => Promise<void>
export type WorkAdmission = (sessionId: string, input: SessionInput,
  admit: (beforeDispatch?: () => void, verifyKickoff?: VerifyKickoff) => Promise<DeliveryReceipt>) => Promise<DeliveryReceipt>

/** Resolve mutable services and state at use time, including after asynchronous history reads. */
export interface WorkInboxHost {
  projectId(): string | undefined
  store(): Pick<SessionStore, 'getState' | 'isConversationArchived' | 'readSessionLog' | 'appendMessages'>
  prepareRecovery(state: SessionState): Promise<void>
  alignment(): (Pick<WorkAlignment, 'get' | 'currentContext'> & {
    store: Pick<WorkAlignment['store'], 'workKickoff' | 'pendingWorkKickoffs' | 'stampWorkKickoff' | 'recordWorkKickoff'
      | 'inspectWorkKickoff' | 'beginWorkKickoff' | 'pendingWorkNotifications' | 'prepareWorkNotificationDelivery' | 'settleWorkNotifications'>
  }) | undefined
  inputs(): Pick<InputRequests, 'get' | 'invalidatePending'>
  states(): Readonly<Record<string, SessionState>>
  hasSession(id: string): boolean
  getSessionState(id: string): SessionState | null | undefined
  resolveSessionIdentity(id: string): string
  isSessionBusy(id: string): boolean
  hasActiveCall(id: string): boolean
  isWaitingForExternalExecution(id: string): boolean
  assertFolderAccess(id: string): void
  assertHistoryWritable(id: string): void
  deliver(id: string, input: SessionInput): Promise<DeliveryReceipt>
  deliverKickoff(id: string, input: SessionInput, check: (() => void) | undefined,
    entry: WorkKickoffReceipt, verify?: VerifyKickoff): Promise<DeliveryReceipt>
}

export class WorkInboxCoordinator {
  constructor(private readonly host: WorkInboxHost) {}

  private stopped = false
  private get alignment() { return this.host.alignment() }
  get ordinaryAdmission(): WorkAdmission | undefined { return this.automaticWorkAdmission }

  release(id: string): void {
    this.scheduledAutomaticKickoffs.delete(id)
    this.scheduledWorkNotifications.delete(id)
  }

  start(): void {
    this.stopped = false
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.kickoffWakeTimer)
    this.kickoffWakeTimer = undefined
  }

  async settled(): Promise<void> {
    await this.kickoffDrain
  }

  private automaticWorkAdmission?: WorkAdmission
  private automaticKickoffReconciled?: (entry: WorkKickoff, inspectReason?: string) => Promise<void>
  /** Host controller owns all automatic executor admissions, including ordinary resume/replies. */
  setAutomaticWorkAdmission(handler: WorkAdmission,
    reconciled?: (entry: WorkKickoff, inspectReason?: string) => Promise<void>): void {
    this.automaticWorkAdmission = handler
    this.automaticKickoffReconciled = reconciled
  }

  /** Verify the exact canonical inert target exists on disk before Work can claim it. */
  async validateAutomaticWorkTarget(target: string): Promise<void> {
    const state = this.host.states()[target], durable = await this.host.store().getState(target)
    if (!state || !durable || this.host.resolveSessionIdentity(target) !== target || durable.sessionId !== target
      || durable.projectId !== this.host.projectId() || state.projectId !== this.host.projectId() || durable.mode !== 'session'
      || durable.agentType !== 'general' || durable.parentSessionId || durable.parent || durable.channelBoundary
      || durable.channelSource || durable.automation || durable.statePersistence
      || !durable.automaticWork || durable.executionStatus !== 'pending' || durable.recovery || durable.retirement
      || durable.folderId !== state.folderId || !isDeepStrictEqual(durable.workdir, state.workdir)
      || !isDeepStrictEqual(durable.automaticWork, state.automaticWork) || this.host.isSessionBusy(target)) {
      throw new Error('Automatic target is not a canonical, durable inert executor in this Project')
    }
    this.host.assertFolderAccess(target)
    this.host.assertHistoryWritable(target)
    if (await this.host.store().isConversationArchived?.(target)) throw new Error('Automatic target is archived')
    for await (const row of this.host.store().readSessionLog(physicalSessionId(durable), { strict: true })) {
      if (row.role || row.sessionId !== target) throw new Error('Automatic target history is not inert')
    }
  }

  private readonly scheduledAutomaticKickoffs = new Set<string>()
  private kickoffWakeTimer?: ReturnType<typeof setTimeout>
  private kickoffWakeAt = 0
  private kickoffDrain?: Promise<void>
  private kickoffWakeRequested = false
  private readonly kickoffRetry = new Map<string, { attempts: number; nextAt: number }>()

  /** A finite burst for transient errors; after exhaustion wait for an external wake. */
  private deferAutomaticWorkKickoff(inputId: string): void {
    if (this.stopped || this.alignment?.store.workKickoff(inputId)?.state !== 'pending') return
    const attempts = (this.kickoffRetry.get(inputId)?.attempts ?? 0) + 1
    const delay = [250, 1000, 4000, 16000][attempts - 1]
    this.kickoffRetry.set(inputId, { attempts: Math.min(attempts, 5), nextAt: delay === undefined ? 0 : Date.now() + delay })
    if (delay !== undefined) this.wakeAutomaticWorkKickoffs(delay)
  }

  /** A timer crosses the dispatcher's admission lock/context; do not await wake while claiming. */
  wakeAutomaticWorkKickoffs(delay = 0): void {
    if (this.stopped || !this.alignment || this.kickoffWakeTimer && this.kickoffWakeAt <= Date.now() + delay) return
    clearTimeout(this.kickoffWakeTimer)
    this.kickoffWakeAt = Date.now() + delay
    this.kickoffWakeTimer = setTimeout(() => {
      this.kickoffWakeTimer = undefined
      if (this.kickoffDrain) { this.kickoffWakeRequested = true; return }
      this.kickoffDrain = this.drainAutomaticWorkKickoffs().catch(error => {
        console.warn(`[work-kickoffs] Drain deferred: ${errMsg(error)}`)
      }).finally(() => {
        this.kickoffDrain = undefined
        if (this.kickoffWakeRequested) {
          this.kickoffWakeRequested = false
          this.wakeAutomaticWorkKickoffs()
        }
      })
    }, delay)
    this.kickoffWakeTimer.unref?.()
  }

  /** Reconcile the append/ack crash window before the dispatcher checks for interrupted turns. */
  async recoverAutomaticWorkKickoffs(): Promise<void> {
    for (const entry of this.alignment?.store.pendingWorkKickoffs() ?? []) {
      try { await this.reconcileAutomaticWorkKickoff(entry) }
      catch (error) { console.warn(`[work-kickoffs] Reconciliation could not finish for ${entry.target}: ${errMsg(error)}`) }
    }
  }

  private async drainAutomaticWorkKickoffs(): Promise<void> {
    if (this.stopped || !this.alignment || !this.automaticWorkAdmission) return
    const pending = this.alignment.store.pendingWorkKickoffs()
    const ids = new Set(pending.map(entry => entry.input.id))
    for (const id of this.kickoffRetry.keys()) if (!ids.has(id)) this.kickoffRetry.delete(id)
    for (const entry of pending) {
      if (this.stopped) return
      const delay = (this.kickoffRetry.get(entry.input.id)?.nextAt ?? 0) - Date.now()
      if (delay > 0) { this.wakeAutomaticWorkKickoffs(delay); continue }
      if (this.scheduledAutomaticKickoffs.has(entry.target) || this.host.isSessionBusy(entry.target)) continue
      this.scheduledAutomaticKickoffs.add(entry.target)
      let queued = false
      try {
        if (await this.reconcileAutomaticWorkKickoff(entry, undefined, true)) continue
        this.assertKickoffAvailable(entry)
        const input = Object.freeze({ ...entry.input, source: Object.freeze(entry.input.source) })
        const receipt = await this.automaticWorkAdmission(entry.target, input,
          (check, verify) => this.host.deliverKickoff(entry.target, input, check, entry, verify))
        queued = receipt.status === 'accepted' && receipt.disposition !== 'filtered'
      } catch (error) {
        console.warn(`[work-kickoffs] Admission deferred for ${entry.target}: ${errMsg(error)}`)
      } finally {
        if (!queued) {
          this.scheduledAutomaticKickoffs.delete(entry.target)
          this.deferAutomaticWorkKickoff(entry.input.id)
        }
      }
    }
  }

  assertKickoffAvailable(entry: WorkKickoff, phase: 'pending' | 'recorded' = 'pending'): void {
    const state = this.host.states()[entry.target], work = this.alignment?.get(entry.key)
    if (this.stopped || !state || this.host.resolveSessionIdentity(entry.target) !== entry.target || state.projectId !== this.host.projectId()
      || state.mode !== 'session' || state.agentType !== 'general' || state.parentSessionId || state.parent || state.channelBoundary
      || state.channelSource || state.automation || state.statePersistence
      || state.automaticWork?.key !== entry.key || state.retirement || state.recovery
      || this.host.inputs().get(entry.target) || this.host.hasActiveCall(entry.target)
      || this.host.isWaitingForExternalExecution(entry.target) || !work || work.assignee !== entry.target
      || work.assignmentRevision !== entry.revision || work.automaticExecution?.inputId !== entry.input.id
      || ['done', 'cancelled'].includes(work.status) || this.alignment?.store.workKickoff(entry.input.id)?.state !== phase) {
      throw new Error('Kickoff target or assignment is unavailable, waiting, or changed')
    }
    this.host.assertFolderAccess(entry.target)
    this.host.assertHistoryWritable(entry.target)
  }

  private async reconcileAutomaticWorkKickoff(entry: WorkKickoffReceipt, actualPhysicalId?: string, recoverInterrupted = false): Promise<boolean> {
    const state = this.host.states()[entry.target]
    let found: string | undefined
    try {
      if (!state || this.host.resolveSessionIdentity(entry.target) !== entry.target || state.sessionId !== entry.target
        || state.projectId !== this.host.projectId() || state.retirement || state.mode !== 'session' || state.automaticWork?.key !== entry.key) {
        throw new Error('Canonical Project executor is missing or changed; verify the saved Session state')
      }
      const current = actualPhysicalId ?? physicalSessionId(state)
      for (const id of new Set([entry.physicalId ?? current, current])) {
        for await (const row of this.host.store().readSessionLog(id, { strict: true })) {
          if (row.work_kickoff === undefined) continue
          const stamp = row.work_kickoff as WorkKickoffStamp | null
          if (found || !stamp || stamp.id !== entry.input.id || stamp.target !== entry.target || stamp.key !== entry.key || stamp.revision !== entry.revision
            || row.role !== 'user' || row.timestamp !== entry.input.timestamp || !Array.isArray(row.content)
            || row.content.length !== 2 || row.content[1]?.type !== 'text' || row.content[1]?.text !== entry.input.content) {
            throw new Error('Ambiguous automatic kickoff history; no replay')
          }
          found = id
        }
      }
    } catch (error) {
      if (this.stopped) return true
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code && ['EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'EINTR'].includes(code)) throw error
      const reason = `Automatic kickoff ${entry.input.id} requires inspection: ${errMsg(error)}. Accepted input is retained; inspect the target and stamped physical history. Do not retry or resume this assignment; release/reassign only after reconciling possible effects.`
      this.alignment!.store.inspectWorkKickoff(entry.input.id, reason)
      await this.automaticKickoffReconciled?.(entry, reason)
      return true
    }
    if (!found) return false
    if (recoverInterrupted && !this.host.hasSession(entry.target)) await this.host.prepareRecovery(state!)
    this.alignment!.store.recordWorkKickoff(entry.input.id, found)
    if (recoverInterrupted) await this.automaticKickoffReconciled?.(entry)
    return true
  }

  attachAutomaticWorkKickoff(session: Pick<Session, 'attachAutomaticKickoff'>, input: SessionInput, entry: WorkKickoffReceipt,
    check?: () => void, verify?: VerifyKickoff): void {
    const store = this.alignment!.store
    let appendedPhysicalId: string | undefined
    session.attachAutomaticKickoff(input, {
      append: async (physicalId, message, signal) => {
        const latest = store.workKickoff(entry.input.id)
        if (!latest || latest.state !== 'pending') return false
        if (await this.reconcileAutomaticWorkKickoff(latest, physicalId)) return false
        if (!verify) throw new Error('Automatic kickoff isolation verifier is unavailable')
        await verify(signal)
        signal.throwIfAborted()
        this.assertKickoffAvailable(latest)
        check?.()
        store.stampWorkKickoff(input.id, physicalId, latest.physicalId)
        const stamp = { id: input.id, key: entry.key, target: entry.target, revision: entry.revision }
        await this.host.store().appendMessages(physicalId, [{ ...message, timestamp: latest.input.timestamp, work_kickoff: stamp }])
        this.assertKickoffAvailable(entry)
        appendedPhysicalId = physicalId
        return true
      },
      settle: () => {
        if (!appendedPhysicalId) throw new Error('Automatic kickoff append was not confirmed')
        this.assertKickoffAvailable(entry)
        store.recordWorkKickoff(input.id, appendedPhysicalId)
      },
      verifyBeforeInference: async signal => {
        if (!verify) throw new Error('Automatic kickoff isolation verifier is unavailable')
        await verify(signal)
      },
      beforeInference: () => {
        this.assertKickoffAvailable(entry, 'recorded')
        check?.()
        store.beginWorkKickoff(entry)
      },
      finished: () => {
        this.scheduledAutomaticKickoffs.delete(entry.target)
        this.deferAutomaticWorkKickoff(entry.input.id)
        // Retry ordinary notices deferred by automatic admission, never as kickoff input.
        if (appendedPhysicalId) void this.recoverWorkNotifications().catch(error => console.warn(`[work-notifications] Recovery deferred: ${errMsg(error)}`))
      },
    })
  }

  private readonly scheduledWorkNotifications = new Map<string, string>()

  private workNotificationRecipient(target: string): SessionState | undefined {
    const state = this.host.getSessionState(target)
    if (state?.sessionId === target && state.projectId === this.host.projectId()
      && (state.mode ?? 'session') === 'session' && !state.retirement && !state.recovery) return state
  }

  /** Recover durable routing facts, also used after each mutation. One marker per recipient. */
  async recoverWorkNotifications(): Promise<void> {
    if (!this.alignment || this.stopped) return
    const pending = this.alignment.store.pendingWorkNotifications()
    for (const target of new Set(pending.map(notice => notice.target))) {
      const state = this.workNotificationRecipient(target)
      // Do not bypass automatic admission or revive temporary/retired sessions.
      if (!state || this.scheduledWorkNotifications.has(target)) continue
      if (!state.lastActivityAt && state.topicRequestHash && state.executionStatus === 'pending') continue
      const id = `work-wake:${target}:${crypto.randomUUID()}`
      this.scheduledWorkNotifications.set(target, id)
      try {
        const receipt = await this.host.deliver(target, {
          kind: 'message', id, timestamp: new Date().toISOString(), policy: 'next-step',
          source: { kind: 'event', eventId: target, type: 'work-notification-wake', source: 'work-notebook' }, content: '',
        })
        if (receipt.status !== 'accepted' || receipt.disposition === 'filtered') this.releaseWorkNotification(target, id)
      } catch (error) {
        this.releaseWorkNotification(target, id)
        // Facts remain pending, including when a coordinator has no usable runtime/folder.
        console.warn(`[work-notifications] Admission deferred for ${target}: ${errMsg(error)}`)
      }
    }
  }

  private releaseWorkNotification(target: string, id: string): boolean {
    if (this.scheduledWorkNotifications.get(target) !== id) return false
    return this.scheduledWorkNotifications.delete(target)
  }

  configureWorkNotifications(session: Pick<Session, 'prepareWorkNotification' | 'revalidateWorkNotification'
    | 'workNotificationFinished' | 'inputPersisted'>, target: string): void {
    const wake = () => {
      void this.recoverWorkNotifications().catch(error => console.warn(`[work-notifications] Recovery deferred: ${errMsg(error)}`))
    }
    session.prepareWorkNotification = async marker => {
      if (this.scheduledWorkNotifications.get(target) !== marker.id) return null
      let prepared = false
      try {
        const store = this.alignment?.store
        const state = this.workNotificationRecipient(target)
        const pending = store?.pendingWorkNotifications(target)
        if (!store || !state || !pending?.length) return null
        // A crash between history append and receipt settlement must not duplicate a handoff.
        const recorded = new Set<string>()
        const physicalId = physicalSessionId(state)
        const physicalIds = new Set([physicalId, ...pending.flatMap(notice => notice.deliveryPhysicalIds ?? [])])
        for (const stampedId of physicalIds) for await (const row of this.host.store().readSessionLog(stampedId)) {
          if (row.role !== 'user' || row.name !== '__work_notification__' || !Array.isArray(row.content)) continue
          const first = row.content[0] as { type?: string; text?: string } | undefined
          if (first?.type !== 'text' || !first.text?.startsWith('<event type="work-notification" source="work-notebook"')) continue
          const text = JSON.stringify(row.content)
          // New comment receipts are read only from the host event tag, never its prose.
          const stampedIds = new Set(/ workNotificationIds="([^"]*)"/.exec(first.text)?.[1]?.split(','))
          for (const notice of pending) {
            if (isWorkNoteNotification(notice) ? stampedIds.has(notice.id) : text.includes(`[work-notification:${notice.id}]`)) recorded.add(notice.id)
          }
        }
        const current = this.workNotificationRecipient(target)
        if (this.scheduledWorkNotifications.get(target) !== marker.id || !current
          || physicalSessionId(current) !== physicalId) return null
        const { notices, records } = store.prepareWorkNotificationDelivery(target, pending.map(notice => notice.id), recorded)
        if (!notices.length) {
          if (this.releaseWorkNotification(target, marker.id) && store.pendingWorkNotifications(target).length) wake()
          return null
        }
        const content = workNotificationContent(notices, records)
        prepared = true
        return { ...marker, source: { kind: 'event', eventId: marker.id, type: 'work-notification', source: 'work-notebook',
          senderName: '__work_notification__', attributes: { workNotificationIds: notices.map(notice => notice.id) } }, content }
      } finally {
        if (!prepared) this.releaseWorkNotification(target, marker.id)
      }
    }
    session.revalidateWorkNotification = (input, physicalId) => {
      if (input.source.kind !== 'event') return null
      const store = this.alignment?.store
      const ids = input.source.attributes?.workNotificationIds
      if (!store || !this.workNotificationRecipient(target) || this.scheduledWorkNotifications.get(target) !== input.id
        || !Array.isArray(ids) || !ids.every(id => typeof id === 'string')) return null
      const { notices, records } = store.prepareWorkNotificationDelivery(target, ids, new Set(), physicalId)
      if (notices.length) return { ...input, content: workNotificationContent(notices, records),
        source: { ...input.source, attributes: { workNotificationIds: notices.map(notice => notice.id) } } }
      if (this.releaseWorkNotification(target, input.id) && store.pendingWorkNotifications(target).length) wake()
      return null
    }
    session.workNotificationFinished = input => {
      if (input.source.kind === 'event' && input.source.type === 'work-notification') this.releaseWorkNotification(target, input.id)
    }
    session.inputPersisted = input => {
      if (input.source.kind !== 'event' || input.source.type !== 'work-notification') return
      const ids = input.source.attributes?.workNotificationIds
      if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) this.alignment?.store.settleWorkNotifications(ids)
      if (this.releaseWorkNotification(target, input.id)
        && this.alignment?.store.pendingWorkNotifications(target).some(notice => !Array.isArray(ids) || !ids.includes(notice.id))) wake()
    }
  }

  async notifyWorkChange(record: WorkRecord, previous?: WorkRecord): Promise<void> {
    if (!this.alignment) throw new Error('Work alignment is not configured.')
    this.wakeAutomaticWorkKickoffs()
    for (const sessionId of Object.keys(this.host.states())) {
      const input = this.host.inputs().get(sessionId, true)
      if (input?.workContext && !this.alignment.currentContext(input.workContext)) {
        await this.host.inputs().invalidatePending(sessionId, input.id, `The goal path changed at ${record.title}. Re-evaluate the missing information in its new context.`)
      }
    }
    await this.recoverWorkNotifications()
  }
}
