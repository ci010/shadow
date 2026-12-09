import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname } from 'node:path'
import { promisify } from 'node:util'
import { isWindows } from '../utils/runtime.ts'

const execFileAsync = promisify(execFile)

export const NODE_PROCESS_PROBE_OPERATION = 'node.process.probe'

export interface ProcessLedgerEntry {
  version: 1
  pid: number
  /** OS-reported process creation timestamp (ISO or platform token) when available. */
  processStartTime?: string
  runtimeId: string
  projectId?: string
  sessionId?: string
  execId?: string
  deviceId: string
  commandSummary: string
  cwd?: string
  startedAt: string
  exitedAt?: string
  exitCode?: number
}

export interface ProcessLedgerDocument {
  version: 1
  entries: ProcessLedgerEntry[]
}

export type ProcessOwnershipKind = 'active-shadow' | 'orphaned-shadow' | 'external'

export interface InspectedShadowProcess {
  pid: number
  processStartTime?: string
  ownership: 'active-shadow' | 'orphaned-shadow'
  runtimeId: string
  projectId?: string
  sessionId?: string
  execId?: string
  deviceId: string
  commandSummary: string
  startedAt: string
}

export interface PortOccupancyProbe {
  port: number
  state: 'free' | 'occupied' | 'unknown'
  pid?: number
  processName?: string
  processStartTime?: string
  ownership?: ProcessOwnershipKind
  sessionId?: string
  projectId?: string
  commandSummary?: string
  error?: string
}

export interface NodeProcessProbeResult {
  nodeId: string
  runtimeId: string
  probedAt: string
  osProbeSupported: boolean
  activeProcesses: InspectedShadowProcess[]
  orphanedProcesses: InspectedShadowProcess[]
  ports: PortOccupancyProbe[]
}

export interface OsProcessSnapshot {
  pid: number
  startTime?: string
  name?: string
}

export interface OsPortListener {
  port: number
  pid: number
  processName?: string
  processStartTime?: string
}

export interface OsProcessInspector {
  /** Inspect whether specific PIDs are alive and return their OS startTime + name. */
  inspectPids(pids: readonly number[], signal?: AbortSignal): Promise<Map<number, OsProcessSnapshot> | null>
  /** Inspect TCP listening sockets for specific ports. */
  inspectListeningPorts(ports: readonly number[], signal?: AbortSignal): Promise<Map<number, OsPortListener> | null>
}

const MAX_COMMAND_SUMMARY = 120
const MAX_LEDGER_ENTRIES = 256
const EXITED_RETENTION_MS = 15 * 60_000

export function summarizeCommand(command: string): string {
  const singleLine = command.replace(/\s+/g, ' ').trim()
  if (!singleLine) return '(empty)'
  return singleLine.length > MAX_COMMAND_SUMMARY
    ? `${singleLine.slice(0, MAX_COMMAND_SUMMARY - 1)}…`
    : singleLine
}

export function normalizeStartTime(value: string | undefined): string | undefined {
  if (!value) return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Date.parse(trimmed)
  if (Number.isFinite(parsed)) {
    // Round to nearest second so minor sub-second formatting differences do not mismatch.
    return new Date(Math.floor(parsed / 1000) * 1000).toISOString()
  }
  return trimmed
}

export function startTimesMatch(recorded: string | undefined, live: string | undefined): boolean {
  const a = normalizeStartTime(recorded)
  const b = normalizeStartTime(live)
  if (!a || !b) return true
  if (a === b) return true
  const ta = Date.parse(a)
  const tb = Date.parse(b)
  if (Number.isFinite(ta) && Number.isFinite(tb)) return Math.abs(ta - tb) <= 2_000
  return false
}

export class DefaultOsProcessInspector implements OsProcessInspector {
  async inspectPids(pids: readonly number[], signal?: AbortSignal): Promise<Map<number, OsProcessSnapshot> | null> {
    const unique = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))]
    if (!unique.length) return new Map()
    signal?.throwIfAborted()
    if (isWindows) return inspectWindowsPids(unique, signal)
    return inspectPosixPids(unique, signal)
  }

  async inspectListeningPorts(ports: readonly number[], signal?: AbortSignal): Promise<Map<number, OsPortListener> | null> {
    const unique = [...new Set(ports.filter(p => Number.isInteger(p) && p >= 1 && p <= 65535))]
    if (!unique.length) return new Map()
    signal?.throwIfAborted()
    if (isWindows) return inspectWindowsPorts(unique, signal)
    return inspectPosixPorts(unique, signal)
  }
}

async function inspectWindowsPids(pids: readonly number[], signal?: AbortSignal): Promise<Map<number, OsProcessSnapshot> | null> {
  const list = pids.join(',')
  const script = [
    `$ErrorActionPreference='SilentlyContinue'`,
    `$out = @(Get-CimInstance Win32_Process -Filter "${pids.map(p => `ProcessId=${p}`).join(' OR ')}" | ForEach-Object {`,
    `  [pscustomobject]@{ pid=[int]$_.ProcessId; name=[string]$_.Name; startTime=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{$null}) }`,
    `})`,
    `ConvertTo-Json -InputObject $out -Compress`,
  ].join('; ')
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 6_000, maxBuffer: 512 * 1024, signal,
    })
    const parsed = parseJsonArray(stdout)
    const map = new Map<number, OsProcessSnapshot>()
    for (const row of parsed) {
      const pid = Number(row.pid)
      if (!Number.isSafeInteger(pid) || pid <= 0) continue
      map.set(pid, {
        pid,
        name: typeof row.name === 'string' && row.name ? row.name : undefined,
        startTime: typeof row.startTime === 'string' && row.startTime ? normalizeStartTime(row.startTime) : undefined,
      })
    }
    return map
  } catch (error) {
    if (signal?.aborted) throw error
    // Fallback to process.kill(pid, 0) liveness check without startTime if PowerShell fails.
    const fallback = new Map<number, OsProcessSnapshot>()
    for (const pid of pids) {
      if (isPidAlive(pid)) fallback.set(pid, { pid })
    }
    return fallback
  }
}

async function inspectWindowsPorts(ports: readonly number[], signal?: AbortSignal): Promise<Map<number, OsPortListener> | null> {
  const portList = ports.join(',')
  const script = [
    `$ErrorActionPreference='SilentlyContinue'`,
    `$ports = @(${portList})`,
    `$conns = @(Get-NetTCPConnection -State Listen | Where-Object { $ports -contains [int]$_.LocalPort })`,
    `$pids = @($conns | Select-Object -ExpandProperty OwningProcess -Unique)`,
    `$procs = @{}`,
    `if ($pids.Count -gt 0) {`,
    `  $filter = ($pids | ForEach-Object { "ProcessId=$_" }) -join ' OR '`,
    `  Get-CimInstance Win32_Process -Filter $filter | ForEach-Object {`,
    `    $procs[[int]$_.ProcessId] = @{ name=[string]$_.Name; startTime=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}else{$null}) }`,
    `  }`,
    `}`,
    `$out = @($conns | ForEach-Object {`,
    `  $p = [int]$_.OwningProcess; $info = $procs[$p]`,
    `  [pscustomobject]@{ port=[int]$_.LocalPort; pid=$p; processName=$(if($info){$info.name}else{$null}); processStartTime=$(if($info){$info.startTime}else{$null}) }`,
    `})`,
    `ConvertTo-Json -InputObject $out -Compress`,
  ].join('; ')
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 6_000, maxBuffer: 512 * 1024, signal,
    })
    const parsed = parseJsonArray(stdout)
    const map = new Map<number, OsPortListener>()
    for (const row of parsed) {
      const port = Number(row.port)
      const pid = Number(row.pid)
      if (!Number.isInteger(port) || !Number.isSafeInteger(pid) || pid <= 0) continue
      if (!map.has(port)) {
        map.set(port, {
          port,
          pid,
          processName: typeof row.processName === 'string' && row.processName ? row.processName : undefined,
          processStartTime: typeof row.processStartTime === 'string' && row.processStartTime ? normalizeStartTime(row.processStartTime) : undefined,
        })
      }
    }
    return map
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
}

async function inspectPosixPids(pids: readonly number[], signal?: AbortSignal): Promise<Map<number, OsProcessSnapshot> | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'pid=,lstart=,comm=', '-p', pids.join(',')], {
      timeout: 5_000, maxBuffer: 512 * 1024, signal,
    })
    const map = new Map<number, OsProcessSnapshot>()
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.trim().match(/^(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/)
      if (!match) continue
      const pid = Number(match[1])
      if (!Number.isSafeInteger(pid) || pid <= 0) continue
      map.set(pid, {
        pid,
        startTime: normalizeStartTime(match[2]),
        name: match[3].trim() || undefined,
      })
    }
    return map
  } catch (error) {
    if (signal?.aborted) throw error
    // `ps` exits 1 when none of the requested PIDs exist.
    const fallback = new Map<number, OsProcessSnapshot>()
    for (const pid of pids) {
      if (isPidAlive(pid)) fallback.set(pid, { pid })
    }
    return fallback
  }
}

async function inspectPosixPorts(ports: readonly number[], signal?: AbortSignal): Promise<Map<number, OsPortListener> | null> {
  const portSet = new Set(ports)
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'], {
      timeout: 5_000, maxBuffer: 512 * 1024, signal,
    })
    const listeners = new Map<number, { port: number; pid: number; processName?: string }>()
    let currentPid = 0
    let currentCmd: string | undefined
    for (const line of stdout.split(/\r?\n/)) {
      if (!line) continue
      const tag = line[0]
      const value = line.slice(1)
      if (tag === 'p') { currentPid = Number(value); currentCmd = undefined }
      else if (tag === 'c') { currentCmd = value.trim() || undefined }
      else if (tag === 'n' && currentPid > 0) {
        const match = value.match(/:(\d+)$/)
        if (!match) continue
        const port = Number(match[1])
        if (portSet.has(port) && !listeners.has(port)) {
          listeners.set(port, { port, pid: currentPid, processName: currentCmd })
        }
      }
    }
    const pidInfo = listeners.size
      ? await inspectPosixPids([...new Set([...listeners.values()].map(item => item.pid))], signal)
      : new Map<number, OsProcessSnapshot>()
    const result = new Map<number, OsPortListener>()
    for (const [port, item] of listeners) {
      const info = pidInfo?.get(item.pid)
      result.set(port, {
        port,
        pid: item.pid,
        processName: item.processName ?? info?.name,
        processStartTime: info?.startTime,
      })
    }
    return result
  } catch (error) {
    if (signal?.aborted) throw error
    // lsof exits 1 when no matching listeners exist.
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    if (typeof (error as { code?: unknown })?.code === 'number' && (error as { code?: number }).code === 1) {
      return new Map()
    }
    return null
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function parseJsonArray(stdout: string): Record<string, unknown>[] {
  const trimmed = stdout.trim()
  if (!trimmed || trimmed === 'null') return []
  const parsed = JSON.parse(trimmed) as unknown
  if (Array.isArray(parsed)) return parsed.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
  if (parsed && typeof parsed === 'object') return [parsed as Record<string, unknown>]
  return []
}

export class ProcessLedger {
  readonly runtimeId: string
  private readonly entries = new Map<string, ProcessLedgerEntry>()
  private loaded = false
  private persistQueue: Promise<void> = Promise.resolve()

  constructor(
    private readonly ledgerPath: string,
    readonly deviceId: string,
    private readonly inspector: OsProcessInspector = new DefaultOsProcessInspector(),
    runtimeId?: string,
  ) {
    this.runtimeId = runtimeId ?? `${deviceId}-${createHash('sha256').update(`${Date.now()}:${randomUUID()}`).digest('hex').slice(0, 12)}`
  }

  private key(pid: number, runtimeId: string): string {
    return `${runtimeId}:${pid}`
  }

  async init(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.ledgerPath, 'utf8')
      const doc = JSON.parse(raw) as Partial<ProcessLedgerDocument>
      if (doc.version === 1 && Array.isArray(doc.entries)) {
        for (const entry of doc.entries) {
          if (isValidLedgerEntry(entry)) {
            this.entries.set(this.key(entry.pid, entry.runtimeId), entry)
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        // Ignore corrupt ledger on boot; future writes will replace it atomically.
      }
    }
  }

  recordStart(input: {
    pid: number
    projectId?: string
    sessionId?: string
    execId?: string
    command: string
    cwd?: string
    startedAt?: Date | string
    processStartTime?: string
  }): ProcessLedgerEntry {
    const startedIso = input.startedAt instanceof Date
      ? input.startedAt.toISOString()
      : (input.startedAt ?? new Date().toISOString())
    const entry: ProcessLedgerEntry = {
      version: 1,
      pid: input.pid,
      processStartTime: normalizeStartTime(input.processStartTime),
      runtimeId: this.runtimeId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.execId ? { execId: input.execId } : {}),
      deviceId: this.deviceId,
      commandSummary: summarizeCommand(input.command),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      startedAt: startedIso,
    }
    this.entries.set(this.key(entry.pid, entry.runtimeId), entry)
    this.pruneInMemory()
    this.schedulePersist()
    if (!entry.processStartTime) {
      void this.captureStartTime(entry)
    }
    return entry
  }

  recordExit(pid: number, exitCode?: number): void {
    const entry = this.entries.get(this.key(pid, this.runtimeId))
    if (!entry) return
    entry.exitedAt = new Date().toISOString()
    if (exitCode !== undefined) entry.exitCode = exitCode
    this.pruneInMemory()
    this.schedulePersist()
  }

  private async captureStartTime(entry: ProcessLedgerEntry): Promise<void> {
    try {
      const snapshot = await this.inspector.inspectPids([entry.pid])
      const live = snapshot?.get(entry.pid)
      if (live?.startTime && !entry.exitedAt) {
        entry.processStartTime = normalizeStartTime(live.startTime)
        this.schedulePersist()
      }
    } catch {
      // Best-effort OS startTime capture.
    }
  }

  async flush(): Promise<void> {
    await this.persistQueue
  }

  async probe(options: {
    ports?: readonly number[]
    projectId?: string
    /** Live PIDs currently tracked in this runtime's ProcessManager. */
    liveManagedPids?: ReadonlySet<number>
    signal?: AbortSignal
  } = {}): Promise<NodeProcessProbeResult> {
    await this.init()
    options.signal?.throwIfAborted()

    const candidateEntries = [...this.entries.values()].filter(entry => !entry.exitedAt)
    const pidsToCheck = [...new Set(candidateEntries.map(entry => entry.pid))]
    const portsToCheck = [...new Set((options.ports ?? []).filter(p => Number.isInteger(p) && p >= 1 && p <= 65535))]

    const [pidSnapshots, portListeners] = await Promise.all([
      pidsToCheck.length ? this.inspector.inspectPids(pidsToCheck, options.signal) : Promise.resolve(new Map<number, OsProcessSnapshot>()),
      portsToCheck.length ? this.inspector.inspectListeningPorts(portsToCheck, options.signal) : Promise.resolve(new Map<number, OsPortListener>()),
    ])

    const activeProcesses: InspectedShadowProcess[] = []
    const orphanedProcesses: InspectedShadowProcess[] = []
    const classifiedByPid = new Map<number, InspectedShadowProcess>()
    let dirty = false

    for (const entry of candidateEntries) {
      const live = pidSnapshots?.get(entry.pid)
      const isCurrentRuntime = entry.runtimeId === this.runtimeId
      const managedAlive = isCurrentRuntime && options.liveManagedPids?.has(entry.pid) === true

      if (!live && !managedAlive) {
        // Process is gone (or PID not found). Clean up stale prior-runtime entries.
        if (!isCurrentRuntime) {
          this.entries.delete(this.key(entry.pid, entry.runtimeId))
          dirty = true
        }
        continue
      }

      if (live && !startTimesMatch(entry.processStartTime, live.startTime)) {
        // PID was reused by a different OS process; discard stale ledger record.
        this.entries.delete(this.key(entry.pid, entry.runtimeId))
        dirty = true
        continue
      }

      const ownership: 'active-shadow' | 'orphaned-shadow' = isCurrentRuntime ? 'active-shadow' : 'orphaned-shadow'
      const inspected: InspectedShadowProcess = {
        pid: entry.pid,
        ...(live?.startTime ?? entry.processStartTime ? { processStartTime: live?.startTime ?? entry.processStartTime } : {}),
        ownership,
        runtimeId: entry.runtimeId,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        ...(entry.execId ? { execId: entry.execId } : {}),
        deviceId: entry.deviceId,
        commandSummary: entry.commandSummary,
        startedAt: entry.startedAt,
      }
      classifiedByPid.set(entry.pid, inspected)
      if (!options.projectId || !entry.projectId || entry.projectId === options.projectId) {
        if (ownership === 'active-shadow') activeProcesses.push(inspected)
        else orphanedProcesses.push(inspected)
      }
    }

    if (dirty) this.schedulePersist()

    const ports: PortOccupancyProbe[] = portsToCheck.map(port => {
      if (portListeners === null) {
        return { port, state: 'unknown', error: 'OS port probe unavailable on this device' }
      }
      const listener = portListeners.get(port)
      if (!listener) return { port, state: 'free' }
      const matched = classifiedByPid.get(listener.pid)
      if (matched && startTimesMatch(matched.processStartTime, listener.processStartTime)) {
        return {
          port,
          state: 'occupied',
          pid: listener.pid,
          ...(listener.processName ? { processName: listener.processName } : {}),
          ...(listener.processStartTime ? { processStartTime: listener.processStartTime } : {}),
          ownership: matched.ownership,
          ...(matched.sessionId ? { sessionId: matched.sessionId } : {}),
          ...(matched.projectId ? { projectId: matched.projectId } : {}),
          commandSummary: matched.commandSummary,
        }
      }
      return {
        port,
        state: 'occupied',
        pid: listener.pid,
        ...(listener.processName ? { processName: listener.processName } : {}),
        ...(listener.processStartTime ? { processStartTime: listener.processStartTime } : {}),
        ownership: 'external',
      }
    })

    return {
      nodeId: this.deviceId,
      runtimeId: this.runtimeId,
      probedAt: new Date().toISOString(),
      osProbeSupported: pidSnapshots !== null && (portsToCheck.length === 0 || portListeners !== null),
      activeProcesses,
      orphanedProcesses,
      ports,
    }
  }

  private pruneInMemory(): void {
    const now = Date.now()
    for (const [k, entry] of this.entries) {
      if (entry.exitedAt && now - Date.parse(entry.exitedAt) > EXITED_RETENTION_MS) {
        this.entries.delete(k)
      }
    }
    while (this.entries.size > MAX_LEDGER_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (!oldest) break
      this.entries.delete(oldest)
    }
  }

  private schedulePersist(): void {
    const snapshot: ProcessLedgerDocument = {
      version: 1,
      entries: [...this.entries.values()],
    }
    this.persistQueue = this.persistQueue.then(async () => {
      await mkdir(dirname(this.ledgerPath), { recursive: true })
      const temp = `${this.ledgerPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      const handle = await open(temp, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(snapshot, null, 2), 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temp, this.ledgerPath)
    }).catch(() => {
      // Best-effort persistence; never crash runtime on transient disk errors.
    })
  }
}

function isValidLedgerEntry(value: unknown): value is ProcessLedgerEntry {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<ProcessLedgerEntry>
  return v.version === 1
    && Number.isSafeInteger(v.pid) && (v.pid ?? 0) > 0
    && typeof v.runtimeId === 'string' && !!v.runtimeId
    && typeof v.deviceId === 'string' && !!v.deviceId
    && typeof v.commandSummary === 'string'
    && typeof v.startedAt === 'string'
}

export function validateNodeProcessProbeArgs(args: unknown): { ports: number[]; projectId?: string } {
  if (args === undefined || args === null) return { ports: [] }
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('node.process.probe args must be an object')
  }
  const obj = args as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (key !== 'ports' && key !== 'projectId') throw new Error(`Unknown node.process.probe argument: ${key}`)
  }
  const ports: number[] = []
  if (obj.ports !== undefined) {
    if (!Array.isArray(obj.ports) || obj.ports.length > 32) {
      throw new Error('node.process.probe ports must be an array of up to 32 valid port numbers')
    }
    for (const port of obj.ports) {
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port in node.process.probe: ${String(port)}`)
      }
      ports.push(port)
    }
  }
  const projectId = obj.projectId !== undefined ? (typeof obj.projectId === 'string' && obj.projectId.trim() ? obj.projectId.trim() : undefined) : undefined
  return { ports, projectId }
}

export function createNodeProcessProbeHandler(
  ledger: ProcessLedger,
  liveManagedPids: () => ReadonlySet<number>,
) {
  return {
    handles: (operation: string) => operation === NODE_PROCESS_PROBE_OPERATION,
    execute: async (request: { args: unknown }, signal: AbortSignal): Promise<string> => {
      const parsed = validateNodeProcessProbeArgs(request.args)
      const result = await ledger.probe({
        ports: parsed.ports,
        projectId: parsed.projectId,
        liveManagedPids: liveManagedPids(),
        signal,
      })
      return JSON.stringify(result)
    },
  }
}
