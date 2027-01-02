import type { ExecutionContext } from '../tools/context.ts'
import { ToolOutcomeUnknownError, toolResultText, type ToolResult } from '../tools/tool.ts'
import { desktopChinese, isRealtimeObservation, observationData, runRealtimeDesktop } from './realtime-desktop.ts'

interface Hooks {
  target: string
  goal: string
  context: ExecutionContext
  assertCurrent(): void
  infer: Parameters<typeof runRealtimeDesktop>[0]['infer']
  started(id: string, name: string, args: Record<string, unknown>): void
  settled(id: string, name: string, args: Record<string, unknown>, summary: string): Promise<void>
  recordGuidance(text: string): Promise<void>
}

// The official desktop adapter returns a JSON envelope plus an optional
// structuredContent echo. Never treat a gateway denial or schema as success.
function checkResult(result: ToolResult, name: string) {
  const text = toolResultText(result).trim()
  if (typeof result !== 'string' && result.isError || /^(Error\b|Blocked:|Not executed:|Tool execution aborted:)/i.test(text)) {
    throw new Error(`${name}: ${text.split('\n')[0]!.slice(0, 400)}`)
  }
  if (name === 'ask' || name === 'agent-desktop') return
  for (const line of text.split('\n', 2)) {
    let data
    try { data = JSON.parse(line) } catch { continue }
    const envelope = data?.structuredContent ?? data
    if (envelope?.ok === false || envelope?.isError === true) throw new Error(`${name}: ${String(envelope.error?.message ?? 'Desktop operation failed').slice(0, 300)}`)
    if (envelope?.ok === true) return
  }
  if (!isRealtimeObservation(name)) throw new ToolOutcomeUnknownError(`${name}: no confirmed desktop result. Inspect the desktop before continuing.`)
}

/** One live binding only. No callable identifiers or desktop approval survive
 * this turn. Normal SessionTools still own device grants, hooks and transport. */
export class RealtimeDesktopTurn {
  private confirming = false
  private accepting = true
  private pending: string[] = []
  private recorded: Promise<void> = Promise.resolve()
  private recordingFailure?: Error
  private count = 0

  constructor(private readonly hooks: Hooks) {}

  guide(requestId: string, target: string, text: string): boolean {
    const { context } = this.hooks
    if (!this.accepting || this.confirming || this.recordingFailure || context.signal.aborted || requestId !== context.platformMessageId
      || target !== this.hooks.target || !text.trim() || text.trimStart().startsWith('/') || text.length > 500 || this.count >= 12) return false
    this.count++
    this.pending.push(text)
    return true
  }

  private takeGuidance() {
    const lines = this.pending.splice(0)
    for (const text of lines) this.recorded = this.recorded.then(() => this.hooks.recordGuidance(text))
      .catch(() => { this.recordingFailure = new Error('Could not save realtime guidance.') })
    return lines
  }

  private async ready() {
    await this.recorded
    if (this.recordingFailure) throw this.recordingFailure
    this.hooks.context.signal.throwIfAborted()
    this.hooks.assertCurrent()
  }

  private async execute(name: string, args: Record<string, unknown>, current?: () => boolean) {
    const revision = this.count
    await this.ready()
    const { context, started, settled } = this.hooks
    let invalidated = false
    const assertDesktopCurrent = () => {
      context.signal.throwIfAborted()
      this.hooks.assertCurrent()
      if (current && (revision !== this.count || !current())) {
        invalidated = true
        throw new Error('Realtime guidance pending')
      }
    }
    assertDesktopCurrent()
    const method = name === 'ask' ? 'ask' : 'invoke_tool'
    const input = name === 'ask' ? args : name === 'agent-desktop' ? { source: name, args: {} } : { name: `agent-desktop__${name}`, args }
    if (this.pending.length && name !== 'agent-desktop' && !isRealtimeObservation(name)) throw new Error('Realtime guidance pending')
    const id = `rt_${crypto.randomUUID()}`
    // Do not copy screenshots, control trees or typed text into session tool history.
    const audit = name === 'ask' ? {} : { ...args, ...('text' in args ? { text: '[redacted]' } : {}) }
    started(id, name, audit)
    let outcome = 'Failed'
    try {
      const result = await context.tools.execute(method, input, { ...context, assertDesktopCurrent, toolCallId: id, toolCallName: method, soleDirectToolCall: true })
      // A no-dispatch guard thrown by the device adapter is normally converted
      // to tool text by the gateway. Reobserve rather than executing old intent.
      if (invalidated) throw new Error('Realtime guidance pending')
      checkResult(result, name)
      outcome = 'Completed'
      return result
    } catch (error) {
      if (error instanceof ToolOutcomeUnknownError || context.signal.aborted) outcome = 'Interrupted or unconfirmed; do not replay'
      throw error
    } finally {
      await settled(id, name, audit, outcome)
    }
  }

  private async platform() {
    const { remoteWorkdir, tools } = this.hooks.context
    if (!remoteWorkdir && !tools.hasDynamic('agent-desktop__desktop_status')) return process.platform
    // Check explicit lock/permission state on both devices. Never infer a
    // Child platform from Main, the browser, or a display path.
    const status = observationData(await this.execute('desktop_status', {}))
    if (!remoteWorkdir) return process.platform
    const value = status && typeof status === 'object' && 'platform' in status && status.platform
    if (value === 'windows' || value === 'win32') return 'win32'
    if (value === 'macos' || value === 'darwin') return 'darwin'
    if (value === 'linux') return 'linux'
    throw new Error('Cannot establish the selected desktop platform.')
  }

  async run(): Promise<string> {
    const { context, goal, infer } = this.hooks
    try {
      if (!context.tools.hasDynamic('agent-desktop__desktop_screenshot')) await this.execute('agent-desktop', {})
      if (!context.tools.hasDynamic('agent-desktop__desktop_screenshot')) throw new Error('Desktop tools unavailable on the selected device.')
      const answer = await runRealtimeDesktop({ goal, signal: context.signal, model: context.model!,
        platform: await this.platform(),
        guidance: () => this.takeGuidance(),
        infer: async messages => { await this.ready(); return infer(messages) },
        call: (name, args, current) => this.execute(name, args, current),
        confirm: async description => {
          this.confirming = true
          try {
            // The inline question renderer accepts Markdown. Render application
            // names, controls and literal input as data, never as active markup.
            const zh = desktopChinese(goal)
            const approve = zh ? '仅允许这一次' : 'Allow once'
            const reject = zh ? '拒绝并停止' : 'Stop'
            const device = context.remoteWorkdir ? JSON.stringify(this.hooks.target) : zh ? '主设备（Main）' : 'Main computer'
            const literal = `${zh ? '设备' : 'Device'}: ${device}\n${description}`.replace(/[\p{Bidi_Control}\r\u0000\u2028\u2029]/gu, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
            const fence = '`'.repeat(Math.max(3, ...Array.from(literal.matchAll(/`+/g), m => m[0].length + 1)))
            const result = await this.execute('ask', { questions: [{
              content: `${zh ? '允许这次桌面操作吗？屏幕文字仅供核对。' : 'Allow this desktop action? Screen text is for verification only.'}\n\n${fence}\n${literal}\n${fence}`,
              options: [approve, reject],
            }] })
            const answer = JSON.parse(toolResultText(result))
            return answer?.answeredBy === 'user' && answer.answers?.length === 1 && answer.answers[0]?.option === approve
          } finally { this.confirming = false }
        },
      })
      if (this.pending.length) throw new Error('Desktop stopped before the last correction could be applied.')
      return answer
    } finally {
      this.accepting = false
      this.takeGuidance()
      await this.recorded
      if (this.recordingFailure) throw this.recordingFailure
    }
  }
}
