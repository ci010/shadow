import { createHash } from 'node:crypto'
import { permissionBroker } from '../permissions/broker.ts'
import type { PermissionResource } from '../permissions/contract.ts'

export interface BrowserMigrationScope { project: string; sourceNode: string; sourceWorkdir: string; installation: string; profile: string; targetNode: string; targetWorkdir: string; targetInstallation: string; cdpEndpoint: string }

// Preserve the existing importedSource fingerprint, never the legacy grant.
export function migrationIdentity(scope: BrowserMigrationScope): string {
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

export function migrationResource(projectId: string, deviceId: string, resourceId: string, cdp = false, sourceNode?: string): PermissionResource {
  const action = cdp ? 'Export browser state via CDP' : 'Migrate browser profile'
  return {
    projectId, deviceId, resourceId,
    capability: cdp ? 'browser.cdp-export' : 'browser.profile-migration',
    label: sourceNode ? `${action}: ${sourceNode} → ${deviceId}` : action,
  }
}

export async function revokeMigration(scope: BrowserMigrationScope): Promise<void> {
  const broker = permissionBroker()
  if (!broker) throw new Error('Browser permission service unavailable')
  await Promise.all([false, true].map(cdp => broker.revoke(migrationResource(scope.project, scope.targetNode, migrationIdentity(scope), cdp, scope.sourceNode))))
}
