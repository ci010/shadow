import { discoverFolderMcp, FolderMcpDiscoveryError, folderMcpSummary } from '../../mcp/folder.ts'
import { discoverFolderSkills, folderSkillsSummary } from '../../skills/folder.ts'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { FolderRecord } from '../../folders/contracts.ts'
import { folderIdentifier } from '../../folders/identifier.ts'
import type { ExecutionContext } from '../../tools/context.ts'
import type { WorkdirResolution } from '../../sessions/locality.ts'
import { availableExecShells, defaultManagedShell } from '../../execution/processes/shells.ts'
import { getArch, getOs } from '../../utils/runtime.ts'

export interface WorkingContextEnvOptions {
  execEnabled?: boolean
  execNodeOnly?: boolean
  defaultExecShell?: string
  canDelegateTask?: boolean
}

async function renderWorkingContextEnvironment(
  workdir: WorkdirResolution,
  env?: WorkingContextEnvOptions,
): Promise<string | null> {
  if (env?.execEnabled === false) return null
  if (!workdir.available) return null
  const platform = `${getOs()} ${getArch()}`
  if (workdir.locality === 'layerfs') {
    return [
      '## Execution Environment',
      '- Target: LayerFS branch workspace (writes checkpoint automatically; exec mounts/checkpoints/unmounts)',
    ].join('\n')
  }
  if (workdir.locality === 'remote') {
    const lines = [
      '## Execution Environment',
      `- Main host: ${platform} (not the execution target)`,
      `- Remote target: node \`${workdir.workdir.nodeId}\`, workdir \`${workdir.workdir.workdirId}\``,
    ]
    if (env?.execNodeOnly) {
      lines.push('- JavaScript-only exec (Main compute); bridged filesystem tools stay on the Child without OS-shell or Main fallback.')
    } else {
      lines.push('- Child chooses its default OS shell; timeout_ms is 1-120000 (terminates on timeout). Use relative cwd paths only; never pass Main paths or display paths.')
      if (env?.canDelegateTask !== false) {
        lines.push('- `subagent` inherits the selected remote workspace automatically (review/retry run on Main; task OS commands run on the Child).')
      }
    }
    return lines.join('\n')
  }
  const defaultShell = env?.execNodeOnly ? 'javascript' : env?.defaultExecShell ?? defaultManagedShell()
  const detectedShells = env?.execNodeOnly ? [] : await availableExecShells()
  const availableLine = env?.execNodeOnly
    ? 'javascript only; OS shells unavailable'
    : [...detectedShells.map(shell => shell.default ? `${shell.name} (default)` : shell.name), 'javascript'].join(', ')
  return [
    '## Execution Environment',
    `- Platform: ${platform}`,
    `- Default shell: ${defaultShell}`,
    `- Available shells: ${availableLine}`,
  ].join('\n')
}

export async function prepareWorkingContext(
  workdir: WorkdirResolution,
  folderId?: string,
  folder?: FolderRecord,
  signal?: AbortSignal,
  admin = false,
  remoteInstructions?: { content: string },
  context?: ExecutionContext,
  env?: WorkingContextEnvOptions,
): Promise<string> {
  const base = [
    '# Working context snapshot',
    `- Selected Project workspace: ${folderId ? JSON.stringify({ id: folderId, ...(folder ? { identifier: folderIdentifier(folder.id, folder.name), name: folder.name, kind: folder.kind ?? 'local' } : {}) }) : 'none'}`,
    !workdir.available ? `- Working directory: unavailable (${workdir.reason}); node=${JSON.stringify(workdir.workdir.nodeId)}; resource=${JSON.stringify(workdir.workdir.workdirId)}`
      : workdir.locality === 'layerfs' ? `- Working directory: LayerFS sandbox; mount=${JSON.stringify(workdir.workspace)}; sandbox path=${JSON.stringify(folder?.path ?? 'unknown')}`
      : workdir.locality === 'local' ? `- Default cwd: ${JSON.stringify(workdir.path)}`
      : `- Working directory: remote; node=${JSON.stringify(workdir.workdir.nodeId)}; resource=${JSON.stringify(workdir.workdir.workdirId)}`,
  ]
  if (!workdir.available) {
    base.push('The working directory is unavailable. Do not fall back to Main or Project Home.')
  } else if (workdir.locality === 'remote') {
    base.push('Use the remote executor only; never resolve display paths on Main.')
  }
  if (!folderId) {
    base.push('No Workspace selected: use session data for working files; save final local files to the appropriate OS user folder (Documents, Pictures, etc.) under Shadow only when requested.')
  }
  if (folder?.kind === 'layerfs' && folder.location) {
    base.push(`- LayerFS execution device: ${JSON.stringify(folder.location.nodeId)}; target Project scope: ${JSON.stringify(folder.location.projectScope)}.`)
  }
  if (folderId && !folder) {
    base.push('Selected-workspace metadata is unavailable to context preparation; no names, paths or scoped instructions are inferred from cwd.')
  }

  const sections: string[] = [base.join('\n')]
  const execEnv = await renderWorkingContextEnvironment(workdir, env)
  if (execEnv) sections.push(execEnv)

  if (folder?.kind === 'layerfs' && workdir.available && workdir.locality === 'layerfs') {
    sections.push(
      'LayerFS branch workspace: SDK reads/edits checkpoint automatically; exec mounts, checkpoints even nonzero exits, and unmounts. Never resolve sandbox/display paths on Main. See `v:skills/layerfs-worker` (or `layerfs-manager` / `layerfs-setup`).',
      [
        '## Applicable workspace instructions',
        '- Source: AGENTS.md inside the selected LayerFS committed branch.',
        '- Scope: this workspace and descendants only.',
        remoteInstructions ? remoteInstructions.content || '(No root AGENTS.md content.)' : '(LayerFS root AGENTS.md has not been loaded in this snapshot. Read root AGENTS.md through the LayerFS committed branch or invoke workspace_use to load it; never read the sandbox display path on Main.)',
      ].join('\n'),
    )
    return sections.join('\n\n')
  }

  // Remote instructions must be read through the authorized executor, never a display path.
  if (folder?.kind === 'remote' && workdir.available && workdir.locality === 'remote') {
    const scope = { folderId: folder.id, path: folder.path, workdir: { nodeId: workdir.workdir.nodeId, workdirId: workdir.workdir.workdirId } }
    sections.push([
      '## Applicable workspace instructions',
      '- Source: AGENTS.md relative to the selected remote workdir.',
      '- Scope: this workspace and descendants only.',
      remoteInstructions ? remoteInstructions.content || '(No root AGENTS.md content.)' : '(Remote root AGENTS.md has not been loaded in this snapshot.)',
    ].join('\n'))
    if (context) {
      const remoteSkills = await discoverFolderSkills(scope, admin, context)
      if (remoteSkills.length > 0) sections.push(folderSkillsSummary(remoteSkills, scope))
    } else {
      sections.push('Selected-folder skills: read v:skills/folder for remote discovery. Never read remote skill paths on Main.')
    }
    return sections.join('\n\n')
  }

  // Never read remote metadata paths or an unavailable capability on Main.
  if (!folder || folder.kind === 'remote' || folder.kind === 'layerfs' || !workdir.available || workdir.locality !== 'local') {
    return sections.join('\n\n')
  }

  const instructionsPath = join(folder.path, 'AGENTS.md')
  let instructions = ''
  try {
    if ((await stat(instructionsPath)).size > 128_000) throw new Error('Workspace AGENTS.md exceeds the 128000-byte context preparation limit.')
    instructions = await readFile(instructionsPath, { encoding: 'utf8', signal })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (instructions.trim()) {
    sections.push([
      '## Applicable workspace instructions',
      `- Source: ${JSON.stringify(instructionsPath)}`,
      '- Scope: this folder and descendants only.',
      instructions,
    ].join('\n'))
  }

  const scope = { folderId: folder.id, path: folder.path }
  const folderSkills = await discoverFolderSkills(scope, admin)
  if (folderSkills.length > 0) {
    sections.push(folderSkillsSummary(folderSkills, scope))
  }

  try {
    const folderMcp = await discoverFolderMcp(folder)
    if (folderMcp.length > 0) {
      sections.push(folderMcpSummary(folderMcp))
    }
  } catch (error) {
    // Optional integrations must not prevent initial input persistence or workspace selection.
    // Only declaration failures are recoverable here; explicit MCP use still fails closed.
    if (!(error instanceof FolderMcpDiscoveryError)) throw error
    sections.push([
      '## Folder MCP declarations',
      `Warning: ${error.message}`,
      'Selected-folder MCP sources are unavailable until the declaration is repaired. No folder MCP service was started. Conversation startup and ordinary workspace tools remain available.',
    ].join('\n'))
  }

  return sections.join('\n\n')
}
