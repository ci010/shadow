import type { LayerFSTransport } from './transport.ts'

/**
 * Typed TypeScript client over LayerFS 2.x (`@layerfs/node`) calls used by Shadow.
 *
 * Call signatures and option keys are aligned verbatim with upstream
 * `api/node/src/index.d.ts` (commit `03bf420c395a68d52d17d14d13ba7a3a001c8365`).
 *
 * Covers the 9 call families required by Shadow's tools, runtime lifecycle,
 * resource catalog, VFS, and exec engine:
 * `home`, `machine`, `store`, `project`, `branch`, `commit`, `file`, `sandbox`, `workspace`.
 */

export interface CursorPage<T> {
  items: T[]
  next_cursor?: string | null
  has_more?: boolean
}

export interface CallOptions {
  detail?: boolean
  with?: readonly string[]
  log_tag?: string
}

export interface CallControlOptions {
  signal?: AbortSignal
}

/**
 * LayerFS 2.x `file.*` calls require an absolute path starting with `/` and
 * containing no empty, `.`, or `..` components.
 */
export function normalizeLayerFSPath(path: string): string {
  const trimmed = path.trim()
  if (!trimmed || trimmed === '/' || trimmed === '.') return '/'
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withSlash.replace(/\/+$/, '') || '/'
}

// ── Home ────────────────────────────────────────────────────────────────────
export interface HomeInitOptions extends CallOptions {
  adopt?: boolean
}

export interface HomeGetOptions extends CallOptions {
  with?: readonly ('platforms' | 'tree')[]
}

export interface HomeDoctorOptions extends CallOptions {
  full?: boolean
}

export interface HomeInfo {
  home?: string
  root?: string
  layout?: number
  [key: string]: unknown
}

export interface DoctorReport {
  ok?: boolean
  checks?: Array<Record<string, unknown>>
  issues?: Array<Record<string, unknown>>
  [key: string]: unknown
}

// ── Machine ─────────────────────────────────────────────────────────────────
export interface MachineInfo {
  machine?: string
  name?: string
  platform?: string
  state?: string
  live?: Record<string, unknown>
  [key: string]: unknown
}

export interface MachineListOptions extends CallOptions {
  with?: readonly ('live')[]
}

export interface MachineGetOptions extends CallOptions {
  with?: readonly ('live')[]
}

export interface MachineUpdateOptions extends CallOptions {
  cpus?: number
  memory?: number | string
  image?: string
  docker?: string
  wsl?: string
  daemon?: string
  workspaces?: number
}

export interface MachineImageInfo {
  name?: string
  id?: string
  tag?: string
  [key: string]: unknown
}

// ── Store ───────────────────────────────────────────────────────────────────
export interface StoreCreateOptions extends CallOptions {
  machine?: string
}

export interface StoreListOptions extends CallOptions {
  machine?: string
  with?: readonly ('stats' | 'format')[]
}

export interface StoreGetOptions extends CallOptions {
  with?: readonly ('live' | 'stats' | 'format')[]
}

export interface StoreInfo {
  store?: string
  name?: string
  machine?: string
  schema_version?: number
  [key: string]: unknown
}

export interface RepairMountHoldersReceipt {
  repaired?: number
  [key: string]: unknown
}

// ── Project ─────────────────────────────────────────────────────────────────
export interface ProjectInitOptions extends CallOptions {
  timeout?: number
}

export interface ProjectListOptions extends CallOptions {
  store?: string
  limit?: number
  cursor?: string
  with?: readonly ('stats')[]
}

export interface ProjectInfo {
  project?: string
  store?: string
  name?: string
  commit?: string
  outcome?: string
  engine?: string
  machine?: string
  root?: string
  [key: string]: unknown
}

export interface ProjectExportOptions extends CallOptions {
  branch?: string
  at?: string
  build_against?: string
}

// ── Branch ──────────────────────────────────────────────────────────────────
export interface BranchInfo {
  name?: string
  branch?: string
  commit?: string | null
  head?: string | null
  [key: string]: unknown
}

export interface BranchListOptions extends CallOptions {
  prefix?: string
  exclude_prefix?: string
  limit?: number
  cursor?: string
}

export interface BranchForkOptions extends CallOptions {
  at?: string
}

export interface BranchMergeOptions extends CallOptions {
  into?: string
  units?: unknown
  expected?: string
  message?: string
}

export interface BranchMergeReceipt {
  outcome: 'merged' | 'fast_forward' | 'unchanged'
  commit: string
  branch: string
  parent: string | null
  second_parent: string | null
  merge_base: string | null
  root: string
  units_count: number | null
  [key: string]: unknown
}

export interface BranchPublishOptions extends CallOptions {
  at?: string
  expected?: string
  force?: boolean
}

export interface BranchPublishReceipt {
  outcome: 'published' | 'unchanged'
  commit: string
  branch: string
  source_commit: string
  base: string | null
  root: string
  [key: string]: unknown
}

// ── Commit ──────────────────────────────────────────────────────────────────
export interface CommitInfo {
  commit: string
  parent?: string | null
  second_parent?: string | null
  root?: string
  message?: string
  created_at?: string
  [key: string]: unknown
}

export interface CommitListOptions extends CallOptions {
  at?: string
  limit?: number
  cursor?: string
}

export interface CommitGetOptions extends CallOptions {
  branch?: string
}

export interface CommitDiffOptions extends CallOptions {
  from?: string
  path?: string
  limit?: number
  cursor?: string
  with?: readonly ('patch')[]
}

export interface CommitDiffEntry {
  path: string
  kind?: string
  patch?: string
  [key: string]: unknown
}

export interface CommitDiffResult extends CursorPage<CommitDiffEntry> {
  from?: string | null
  to?: string
  [key: string]: unknown
}

// ── File ────────────────────────────────────────────────────────────────────
export interface FileStatOptions extends CallOptions {
  at?: string
}

export interface FileStatResult {
  path?: string
  kind?: 'file' | 'dir' | 'symlink' | string
  type?: 'file' | 'dir' | 'symlink' | string
  size?: number
  mode?: number | string
  [key: string]: unknown
}

export interface FileListOptions extends CallOptions {
  at?: string
  limit?: number
  cursor?: string
}

export interface FileListEntry {
  name: string
  path?: string
  kind?: 'file' | 'dir' | 'symlink' | string
  type?: 'file' | 'dir' | 'symlink' | string
  size?: number
  [key: string]: unknown
}

export interface FileReadOptions extends CallOptions {
  at?: string
  line?: number
  limit?: number
  offset?: number
  offset_proof?: string
}

export type FileReadResult =
  | {
      binary: true
      size: number
      [key: string]: unknown
    }
  | {
      binary?: false
      text: string
      start_line?: number
      size?: number
      total_lines?: number
      truncated?: boolean
      [key: string]: unknown
    }

export interface FileGlobOptions extends CallOptions {
  exclude?: string
  at?: string
  limit?: number
  cursor?: string
}

export interface FileGrepOptions extends CallOptions {
  include?: string
  exclude?: string
  ignore_case?: boolean
  fixed?: boolean
  after_context?: number
  before_context?: number
  context?: number
  files_only?: boolean
  count?: boolean
  paths?: readonly string[]
  at?: string
  limit?: number
  cursor?: string
}

export interface FileGrepMatch {
  path: string
  line: number
  text: string
  before?: string[]
  after?: string[]
  [key: string]: unknown
}

export interface FileHistoryOptions extends CallOptions {
  at?: string
  traversal?: string
  limit?: number
  cursor?: string
}

export interface FileBlameOptions extends CallOptions {
  at?: string
  line?: number
  limit?: number
}

export interface FileBlameLine {
  line: number
  commit: string
  text?: string
  [key: string]: unknown
}

export interface FileMutationReceipt {
  outcome: string
  commit: string
  branch: string
  root: string
  [key: string]: unknown
}

export interface FileWriteOptions extends CallOptions {
  mode?: string
  expected?: string
  message?: string
}

export interface FileEditOptions extends CallOptions {
  old_string: string | readonly string[]
  new_string: string | readonly string[]
  replace_all?: boolean
  expected?: string
  message?: string
}

export interface FileMkdirOptions extends CallOptions {
  mode?: string
  expected?: string
  message?: string
}

export interface FileRmOptions extends CallOptions {
  recursive?: boolean
  expected?: string
  message?: string
}

export interface FileCopyMoveOptions extends CallOptions {
  expected?: string
  message?: string
}

export interface FileApplyOptions extends CallOptions {
  expected?: string
  message?: string
}

// ── Sandbox ─────────────────────────────────────────────────────────────────
export interface SandboxCreateOptions extends CallOptions {
  machine?: string
  image?: string
  workspaces?: number
}

export interface SandboxListOptions extends CallOptions {
  project?: string
  machine?: string
  limit?: number
  cursor?: string
}

export interface SandboxInfo {
  sandbox?: string
  name?: string
  machine?: string
  platform?: string
  image?: string
  backend?: string
  route?: string
  state?: string
  workspaces?: number | null
  [key: string]: unknown
}

export interface SandboxFilesOptions extends CallOptions {
  depth?: number
  limit?: number
  cursor?: string
  byte_offset?: number
  byte_length?: number
}

export interface SandboxFilesResult {
  text?: string
  content?: string
  bytes?: Uint8Array
  size?: number
  truncated?: boolean
  eof?: boolean
  [key: string]: unknown
}

// ── Workspace ───────────────────────────────────────────────────────────────
export interface WorkspaceMountOptions extends CallOptions {
  sandbox?: string
  host?: boolean
  path?: string
  name?: string
  writeback?: boolean
}

export interface WorkspaceMountReceipt {
  workspace: string
  path: string
  sandbox?: string
  branch?: string
  [key: string]: unknown
}

export interface WorkspaceExecProgress {
  phase: string
  exec?: string
  [key: string]: unknown
}

export interface WorkspaceExecOptions extends CallOptions {
  cwd?: string
  env?: Record<string, string>
  stdin?: string | Uint8Array
  on_progress?: (progress: WorkspaceExecProgress) => void
  signal?: AbortSignal
}

export interface WorkspaceExecReceipt {
  exit_code: number
  stdout?: string
  stderr?: string
  stdout_file?: string | null
  stderr_file?: string | null
  exec?: string
  cancelled?: boolean
  [key: string]: unknown
}

export interface WorkspaceCancelOptions extends CallOptions {
  exec?: string
}

export interface WorkspaceCommitOptions extends CallOptions {
  message?: string
  expected?: string
  force?: boolean
}

export interface WorkspaceUnmountOptions extends CallOptions {
  discard?: boolean
  force?: boolean
}

export interface WorkspaceInfo {
  workspace: string
  project?: string
  branch?: string
  sandbox?: string
  path?: string
  [key: string]: unknown
}

export interface WorkspaceChangesResult {
  changes?: Array<{ path: string; kind: string; [key: string]: unknown }>
  items?: Array<{ path: string; kind: string; [key: string]: unknown }>
  [key: string]: unknown
}

/**
 * Typed LayerFS 2.x client wrapping a `LayerFSTransport`.
 *
 * Every call specifies `mutating: true | false` so the transport enforces
 * Shadow's crash-safety boundary (`ToolNoEffectError` vs `ToolOutcomeUnknownError`).
 */
export class LayerFSClient {
  constructor(private readonly transport: LayerFSTransport) {}

  get connected(): boolean {
    return this.transport.connected
  }

  get workerPid(): number | null {
    return this.transport.workerPid
  }

  start(): Promise<void> {
    return this.transport.start()
  }

  close(): Promise<void> {
    return this.transport.close()
  }

  readonly home = {
    init: (options?: HomeInitOptions, control?: CallControlOptions): Promise<HomeInfo> =>
      this.transport.call('home', 'init', options ? [options] : [], { mutating: true, signal: control?.signal }),
    get: (options?: HomeGetOptions, control?: CallControlOptions): Promise<HomeInfo> =>
      this.transport.call('home', 'get', options ? [options] : [], { mutating: false, signal: control?.signal }),
    doctor: (options?: HomeDoctorOptions, control?: CallControlOptions): Promise<DoctorReport> =>
      this.transport.call('home', 'doctor', options ? [options] : [], { mutating: false, signal: control?.signal }),
  }

  readonly machine = {
    list: (options?: MachineListOptions, control?: CallControlOptions): Promise<CursorPage<MachineInfo>> =>
      this.transport.call('machine', 'list', options ? [options] : [], { mutating: false, signal: control?.signal }),
    get: (name: string, options?: MachineGetOptions, control?: CallControlOptions): Promise<MachineInfo> =>
      this.transport.call('machine', 'get', options ? [name, options] : [name], { mutating: false, signal: control?.signal }),
    start: (name: string, control?: CallControlOptions): Promise<MachineInfo> =>
      this.transport.call('machine', 'start', [name], { mutating: true, signal: control?.signal }),
    stop: (name: string, options?: { force?: boolean }, control?: CallControlOptions): Promise<MachineInfo> =>
      this.transport.call('machine', 'stop', options ? [name, options] : [name], { mutating: true, signal: control?.signal }),
    update: (name: string, options: MachineUpdateOptions, control?: CallControlOptions): Promise<MachineInfo> =>
      this.transport.call('machine', 'update', [name, options], { mutating: true, signal: control?.signal }),
    images: (name: string, control?: CallControlOptions): Promise<CursorPage<MachineImageInfo>> =>
      this.transport.call('machine', 'images', [name], { mutating: false, signal: control?.signal }),
    load_image: (name: string, image: string, control?: CallControlOptions): Promise<Record<string, unknown>> =>
      this.transport.call('machine', 'load_image', [name, image], { mutating: true, signal: control?.signal }),
    doctor: (name: string, options?: { full?: boolean }, control?: CallControlOptions): Promise<DoctorReport> =>
      this.transport.call('machine', 'doctor', options ? [name, options] : [name], { mutating: false, signal: control?.signal }),
  }

  readonly store = {
    create: (name: string, options?: StoreCreateOptions, control?: CallControlOptions): Promise<StoreInfo> =>
      this.transport.call('store', 'create', options ? [name, options] : [name], { mutating: true, signal: control?.signal }),
    list: (options?: StoreListOptions, control?: CallControlOptions): Promise<CursorPage<StoreInfo>> =>
      this.transport.call('store', 'list', options ? [options] : [], { mutating: false, signal: control?.signal }),
    get: (name: string, options?: StoreGetOptions, control?: CallControlOptions): Promise<StoreInfo> =>
      this.transport.call('store', 'get', options ? [name, options] : [name], { mutating: false, signal: control?.signal }),
    doctor: (name: string, control?: CallControlOptions): Promise<DoctorReport> =>
      this.transport.call('store', 'doctor', [name], { mutating: false, signal: control?.signal }),
    repair_mount_holders: (name: string, control?: CallControlOptions): Promise<RepairMountHoldersReceipt> =>
      this.transport.call('store', 'repair_mount_holders', [name], { mutating: true, signal: control?.signal }),
  }

  readonly project = {
    init: (
      projectRef: string,
      folder: string,
      options?: ProjectInitOptions,
      control?: CallControlOptions,
    ): Promise<ProjectInfo> =>
      this.transport.call('project', 'init', [projectRef, folder, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    list: (options?: ProjectListOptions, control?: CallControlOptions): Promise<CursorPage<ProjectInfo>> =>
      this.transport.call('project', 'list', options ? [options] : [], { mutating: false, signal: control?.signal }),
    get: (projectRef: string, control?: CallControlOptions): Promise<ProjectInfo> =>
      this.transport.call('project', 'get', [projectRef], { mutating: false, signal: control?.signal }),
    export: (
      projectRef: string,
      destination: string,
      options?: ProjectExportOptions,
      control?: CallControlOptions,
    ): Promise<Record<string, unknown>> =>
      this.transport.call('project', 'export', options ? [projectRef, destination, options] : [projectRef, destination], { mutating: true, signal: control?.signal }),
    delete: (projectRef: string, control?: CallControlOptions): Promise<Record<string, unknown>> =>
      this.transport.call('project', 'delete', [projectRef], { mutating: true, signal: control?.signal }),
    doctor: (projectRef: string, control?: CallControlOptions): Promise<DoctorReport> =>
      this.transport.call('project', 'doctor', [projectRef], { mutating: false, signal: control?.signal }),
  }

  readonly branch = {
    list: (projectRef: string, options?: BranchListOptions, control?: CallControlOptions): Promise<CursorPage<BranchInfo>> =>
      this.transport.call('branch', 'list', options ? [projectRef, options] : [projectRef], { mutating: false, signal: control?.signal }),
    get: (projectRef: string, branch: string, control?: CallControlOptions): Promise<BranchInfo> =>
      this.transport.call('branch', 'get', [projectRef, branch], { mutating: false, signal: control?.signal }),
    fork: (
      projectRef: string,
      newBranch: string,
      from?: string | null,
      options?: BranchForkOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call(
        'branch',
        'fork',
        from !== undefined && from !== null
          ? [projectRef, newBranch, from, { detail: true, ...options }]
          : [projectRef, newBranch, { detail: true, ...options }],
        { mutating: true, signal: control?.signal },
      ),
    merge: (
      projectRef: string,
      branch: string,
      from: string,
      options?: BranchMergeOptions,
      control?: CallControlOptions,
    ): Promise<BranchMergeReceipt> =>
      this.transport.call('branch', 'merge', [projectRef, branch, from, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    publish: (
      projectRef: string,
      branch: string,
      options?: BranchPublishOptions,
      control?: CallControlOptions,
    ): Promise<BranchPublishReceipt> =>
      this.transport.call('branch', 'publish', [projectRef, branch, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    remove: (
      projectRef: string,
      branch: string,
      control?: CallControlOptions,
    ): Promise<Record<string, unknown>> =>
      this.transport.call('branch', 'remove', [projectRef, branch], { mutating: true, signal: control?.signal }),
  }

  readonly commit = {
    list: (
      projectRef: string,
      branch: string,
      options?: CommitListOptions,
      control?: CallControlOptions,
    ): Promise<CursorPage<CommitInfo>> =>
      this.transport.call('commit', 'list', options ? [projectRef, branch, options] : [projectRef, branch], { mutating: false, signal: control?.signal }),
    get: (
      projectRef: string,
      commitId: string,
      options?: CommitGetOptions,
      control?: CallControlOptions,
    ): Promise<CommitInfo> =>
      this.transport.call('commit', 'get', options ? [projectRef, commitId, options] : [projectRef, commitId], { mutating: false, signal: control?.signal }),
    diff: (
      projectRef: string,
      ref: string,
      options?: CommitDiffOptions,
      control?: CallControlOptions,
    ): Promise<CommitDiffResult> =>
      this.transport.call('commit', 'diff', options ? [projectRef, ref, options] : [projectRef, ref], { mutating: false, signal: control?.signal }),
  }

  readonly file = {
    stat: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileStatOptions,
      control?: CallControlOptions,
    ): Promise<FileStatResult> => {
      const normalized = normalizeLayerFSPath(path)
      return this.transport.call('file', 'stat', options ? [projectRef, branch, normalized, options] : [projectRef, branch, normalized], {
        mutating: false,
        fileRead: true,
        filePath: normalized,
        signal: control?.signal,
      })
    },
    list: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileListOptions,
      control?: CallControlOptions,
    ): Promise<CursorPage<FileListEntry>> => {
      const normalized = normalizeLayerFSPath(path)
      return this.transport.call('file', 'list', options ? [projectRef, branch, normalized, options] : [projectRef, branch, normalized], {
        mutating: false,
        fileRead: true,
        filePath: normalized,
        signal: control?.signal,
      })
    },
    read: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileReadOptions,
      control?: CallControlOptions,
    ): Promise<FileReadResult> => {
      const normalized = normalizeLayerFSPath(path)
      return this.transport.call('file', 'read', options ? [projectRef, branch, normalized, options] : [projectRef, branch, normalized], {
        mutating: false,
        fileRead: true,
        filePath: normalized,
        signal: control?.signal,
      })
    },
    glob: (
      projectRef: string,
      branch: string,
      pattern: string,
      path?: string | null,
      options?: FileGlobOptions,
      control?: CallControlOptions,
    ): Promise<CursorPage<string>> => {
      const args: unknown[] = [projectRef, branch, pattern]
      if (path !== undefined && path !== null) args.push(normalizeLayerFSPath(path))
      if (options) args.push(options)
      return this.transport.call('file', 'glob', args, { mutating: false, signal: control?.signal })
    },
    grep: (
      projectRef: string,
      branch: string,
      pattern: string,
      path?: string | null,
      options?: FileGrepOptions,
      control?: CallControlOptions,
    ): Promise<CursorPage<FileGrepMatch>> => {
      const args: unknown[] = [projectRef, branch, pattern]
      if (path !== undefined && path !== null) args.push(normalizeLayerFSPath(path))
      if (options) args.push(options)
      return this.transport.call('file', 'grep', args, { mutating: false, signal: control?.signal })
    },
    history: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileHistoryOptions,
      control?: CallControlOptions,
    ): Promise<CursorPage<CommitInfo>> => {
      const normalized = normalizeLayerFSPath(path)
      return this.transport.call('file', 'history', options ? [projectRef, branch, normalized, options] : [projectRef, branch, normalized], {
        mutating: false,
        signal: control?.signal,
      })
    },
    blame: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileBlameOptions,
      control?: CallControlOptions,
    ): Promise<FileBlameLine[] | Record<string, unknown>> => {
      const normalized = normalizeLayerFSPath(path)
      return this.transport.call('file', 'blame', options ? [projectRef, branch, normalized, options] : [projectRef, branch, normalized], {
        mutating: false,
        fileRead: true,
        filePath: normalized,
        signal: control?.signal,
      })
    },
    write: (
      projectRef: string,
      branch: string,
      path: string,
      content: string | Uint8Array,
      options?: FileWriteOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'write', [projectRef, branch, normalizeLayerFSPath(path), content, { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
    edit: (
      projectRef: string,
      branch: string,
      path: string,
      options: FileEditOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'edit', [projectRef, branch, normalizeLayerFSPath(path), { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
    mkdir: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileMkdirOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'mkdir', [projectRef, branch, normalizeLayerFSPath(path), { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
    rm: (
      projectRef: string,
      branch: string,
      path: string,
      options?: FileRmOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'rm', [projectRef, branch, normalizeLayerFSPath(path), { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
    cp: (
      projectRef: string,
      branch: string,
      from: string,
      to: string,
      options?: FileCopyMoveOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'cp', [projectRef, branch, normalizeLayerFSPath(from), normalizeLayerFSPath(to), { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
    mv: (
      projectRef: string,
      branch: string,
      from: string,
      to: string,
      options?: FileCopyMoveOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'mv', [projectRef, branch, normalizeLayerFSPath(from), normalizeLayerFSPath(to), { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
    apply: (
      projectRef: string,
      branch: string,
      changes: unknown,
      options?: FileApplyOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('file', 'apply', [projectRef, branch, changes, { detail: true, ...options }], {
        mutating: true,
        signal: control?.signal,
      }),
  }

  readonly sandbox = {
    create: (name: string, options?: SandboxCreateOptions, control?: CallControlOptions): Promise<SandboxInfo> =>
      this.transport.call('sandbox', 'create', [name, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    list: (options?: SandboxListOptions, control?: CallControlOptions): Promise<CursorPage<SandboxInfo>> =>
      this.transport.call('sandbox', 'list', options ? [options] : [], { mutating: false, signal: control?.signal }),
    get: (name: string, options?: { with?: readonly ('stats')[] }, control?: CallControlOptions): Promise<SandboxInfo> =>
      this.transport.call('sandbox', 'get', options ? [name, options] : [name], { mutating: false, signal: control?.signal }),
    remove: (name: string, options?: { force?: boolean }, control?: CallControlOptions): Promise<Record<string, unknown>> =>
      this.transport.call('sandbox', 'remove', options ? [name, options] : [name], { mutating: true, signal: control?.signal }),
    files: (
      name: string,
      filePath?: string | null,
      options?: SandboxFilesOptions,
      control?: CallControlOptions,
    ): Promise<SandboxFilesResult> => {
      const args: unknown[] = [name]
      if (filePath !== undefined && filePath !== null) args.push(filePath)
      if (options) args.push(options)
      return this.transport.call('sandbox', 'files', args, { mutating: false, signal: control?.signal })
    },
    doctor: (name: string, options?: { full?: boolean }, control?: CallControlOptions): Promise<DoctorReport> =>
      this.transport.call('sandbox', 'doctor', options ? [name, options] : [name], { mutating: false, signal: control?.signal }),
  }

  readonly workspace = {
    list: (options?: { sandbox?: string; limit?: number; cursor?: string }, control?: CallControlOptions): Promise<CursorPage<WorkspaceInfo>> =>
      this.transport.call('workspace', 'list', options ? [options] : [], { mutating: false, signal: control?.signal }),
    mount: (
      projectRef: string,
      branch: string,
      options?: WorkspaceMountOptions,
      control?: CallControlOptions,
    ): Promise<WorkspaceMountReceipt> =>
      this.transport.call('workspace', 'mount', [projectRef, branch, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    exec: (
      workspace: string,
      command: string,
      options?: WorkspaceExecOptions,
    ): Promise<WorkspaceExecReceipt> => {
      const { on_progress, signal, ...wireOpts } = options ?? {}
      return this.transport.call(
        'workspace',
        'exec',
        [workspace, command, { detail: true, ...wireOpts }],
        {
          mutating: true,
          signal,
          onProgress: on_progress
            ? (data) => {
                if (data && typeof data === 'object') {
                  on_progress(data as WorkspaceExecProgress)
                }
              }
            : undefined,
        },
      )
    },
    cancel: (
      workspace: string,
      options?: WorkspaceCancelOptions,
      control?: CallControlOptions,
    ): Promise<Record<string, unknown>> =>
      this.transport.call('workspace', 'cancel', options ? [workspace, options] : [workspace], { mutating: true, signal: control?.signal }),
    commit: (
      workspace: string,
      options?: WorkspaceCommitOptions,
      control?: CallControlOptions,
    ): Promise<FileMutationReceipt> =>
      this.transport.call('workspace', 'commit', [workspace, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    unmount: (
      workspace: string,
      options?: WorkspaceUnmountOptions,
      control?: CallControlOptions,
    ): Promise<Record<string, unknown>> =>
      this.transport.call('workspace', 'unmount', [workspace, { detail: true, ...options }], { mutating: true, signal: control?.signal }),
    status: (workspace: string, control?: CallControlOptions): Promise<WorkspaceInfo> =>
      this.transport.call('workspace', 'status', [workspace], { mutating: false, signal: control?.signal }),
    changes: (workspace: string, control?: CallControlOptions): Promise<WorkspaceChangesResult> =>
      this.transport.call('workspace', 'changes', [workspace], { mutating: false, signal: control?.signal }),
  }
}
