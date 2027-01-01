import type { MessageContext } from '../bus/events.ts'
import type { ReasoningEffort, ThinkingConfig } from '../agent/llm-config.ts'
import type { Executor } from '../execution/executor.ts'
import type { ToolBridgeFactory } from '../script-runtime/bridge.ts'
import type { SessionTools } from './registry.ts'
import type { ExecShell } from '../execution/processes/shells.ts'

export interface ExecutionReport {
  content: string
  success: boolean
  attention?: boolean
}

export interface ResolvedToolTarget {
  cwd?: string
  layerfsWorkdir?: { workspace: string }
  remoteWorkdir?: { nodeId: string; workdirId: string; executor: Executor }
  fileChangeTarget: { nodeId: string; workdirId: string; folderId?: string }
}

export interface ExecutionContext extends MessageContext {
  /** Host-only freshness guard immediately before dispatching a streamed action. */
  assertDesktopCurrent?: () => void
  /** Explicit Main-private Web upload lookup, independent of a workspace target. */
  resolveMediaUpload?: (name: string) => Promise<string | null>
  /** Only a successful direct read can publish a video source on its result. */
  videoSources?: Map<string, import('../providers/native-media.ts').VideoSource>
  /** A historical read must resolve to the same target, never a different device/workdir. */
  reopeningVideo?: import('../providers/native-media.ts').VideoSource
  attachNativeMedia?: (callId: string, prepare: () => Promise<import('../providers/native-media.ts').NativeMedia>) => Promise<string | undefined>
  /** Native turn-owned leaf scope and admission handshake; never tool arguments. */
  deferredCalls?: import('../sessions/deferred-calls.ts').DeferredCalls
  onDeferredCallAdmitted?: (sessionId: string) => void
  /** Internal SDK-only transport mode, never accepted as a tool argument. */
  discordAttachmentBytes?: true
  memoryAccess?: import('../memory/contracts.ts').MemoryAccess
  projectId?: string
  evalBridge?: ToolBridgeFactory
  /** Host-only semantic capability, shared with this turn's inference budget. */
  infer?: import('../script-runtime/infer.ts').NodeInference
  inputSource?: 'user' | 'session' | 'event'
  /** Host-admitted session-message sender, for recall provenance (not authority). */
  recallInputSessionId?: string
  /** Only a newly admitted, authenticated owner's direct message; never reconstructed on Retry/Continue. */
  workUserInput?: string
  /** Host-admitted direct Web owner input; absent on Retry, Continue and replay. */
  imageInputId?: string
  /** Host-only Work audit provenance, rechecked after possible human steering. */
  isCronWorkTurn?: () => boolean
  /** Runtime-captured before inference, never supplied in model tool arguments. */
  workStamps?: import('../initiatives/work-contract.ts').WorkStamp[]
  /** Logical session ID (e.g. "discord:1234567890") */
  sessionId: string
  /** Physical session ID - the actual persisted session log identifier */
  physicalSessionId: string
  /**
   * Resolved working directory: a managed session folder or registered folder.
   * Filesystem/shell tools resolve ordinary relative paths here. Explicit
   * v:memory aliases and .tmp use Project Home; private uploads use explicit file references.
   * Falls back to the workspace root when unset.
   */
  cwd?: string
  /** Committed selected Folder identity, never an argument or cwd alias. */
  folderId?: string
  /** Host-stamped sole top-level call; not authority and never trusted from tool args. */
  soleDirectToolCall?: boolean
  /** Original turn identity, independent of any later steers or tool arguments. */
  reportInputId?: string
  /** Only on the original single direct report call; not a durable receipt. */
  stageReport?: (report: ExecutionReport) => void
  /** Host-only sole-call boundary; never available to nested scripts or parallel batches. */
  switchProjectFolder?: (prepared: { folderId: string; workdir: import('../sessions/locality.ts').WorkdirRefV2; content: string }) => Promise<string>
  /** Host-only sole-call boundary to schedule a session context handoff after the tool result is persisted. */
  requestContextHandoff?: (options: { reason?: string }) => void
  /** Resolved resource identity for explicit-target file-change provenance. */
  fileChangeTarget?: { nodeId: string; workdirId: string; folderId?: string }
  /** Host-only, Project-authorized Folder target lookup. Never interprets display paths. */
  resolveToolTarget?: (folder: string, operation: string) => Promise<ResolvedToolTarget>
  /** Only for host-stamped reconciliation of a persisted V1 tool call; not a new targeting API. */
  resolveStoredToolTarget?: (nodeId: string, workdirId: string, operation: string) => Promise<ResolvedToolTarget>
  /** Non-host sandbox identity. Mutually exclusive with cwd and remoteWorkdir; never resolve its paths on Main. */
  layerfsWorkdir?: { workspace: string }
  /** Resource-backed remote workspace. Local-only tools must reject this context. */
  remoteWorkdir?: {
    nodeId: string
    workdirId: string
    executor: Executor
  }
  /** Session-scoped tool overlay - provides filtered, session-aware tool access. */
  tools: SessionTools
  /** Abort signal for the current turn - tools should check this for early cancellation. */
  signal: AbortSignal
  /** Host-only: run after this call result is persisted and emitted to outbound transport. */
  afterToolResultPublished?: (callback: () => void) => void
  /** A real human ask answer resumes an automatic self-check; not an authorization grant. */
  onHumanAskAnswer?: () => void
  /** Provider tool invocation ID, used for idempotent subagent admission. */
  toolCallId?: string
  /** Only the unfinished saved batch; remote shells reconcile instead of re-executing. */
  recoveringToolCall?: boolean
  /** Base tool names sent to the provider for this inference. */
  offeredToolNames?: readonly string[]
  /** Provider-facing tool name; nested script invocations are separate admissions. */
  toolCallName?: string
  /** Host-stamped nested script RPC; never accepted as a model tool argument. */
  scriptInvocation?: boolean
  /** A target-bound JavaScript bridge call: native exec must remain foreground. */
  javascriptInvocation?: boolean
  /** Persist observed writes immediately, including nested script calls that outlive cancellation. */
  recordFileChange?: (change: import('../sessions/file-change-contract.ts').RecordedFileChange) => Promise<void>
  /** Read only this logical session's own recorded edits, across its physical segments. */
  readFileChange?: (id: string, signal: AbortSignal) => Promise<import('../sessions/file-change-contract.ts').RecordedFileChange | undefined>
  /** Resolved default shell for exec in this context, after global/session overrides. */
  defaultExecShell?: ExecShell
  /** LLM model override for this session. */
  model?: string
  /** LLM temperature override for this session. */
  temperature?: number
  /** LLM max tokens override for this session. */
  maxTokens?: number
  /** DeepSeek thinking mode toggle */
  thinking?: ThinkingConfig
  /** DeepSeek reasoning effort level */
  reasoningEffort?: ReasoningEffort
}
