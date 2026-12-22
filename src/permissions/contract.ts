// Renderer-safe wire contract. Keys identify resources; they never grant access.
export type Capability = 'browser.managed-profile' | 'browser.live-attach' | 'browser.profile-migration' | 'browser.cdp-export' | 'desktop.control' | 'clipboard.read'
export type PermissionDecision = 'allow' | 'block' | 'ask'
export interface PermissionResource {
  capability: Capability
  deviceId: string
  resourceId: string
  label: string
  projectId?: string
}
export interface PermissionEntry extends PermissionResource {
  key: string
  decision: PermissionDecision
  lastUsedAt?: string
}
export interface PermissionPrompt extends PermissionResource {
  id: string
  requestedBy: string
  expiresAt: string
}
export interface PermissionActivity {
  at: string
  capability: Capability
  deviceId: string
  label: string
  action: string
}
export interface PermissionSnapshot {
  entries: PermissionEntry[]
  pending: PermissionPrompt[]
  activity: PermissionActivity[]
}
export type PermissionAction = { action: 'resolve'; id: string; decision: 'allow' | 'once' | 'block' | 'dismiss' }
  | { action: 'set'; key: string; decision: PermissionDecision }
  | { action: 'reset' }
export interface RetainedCopy { id: string; projectId: string; label: string; createdAt: string; active: boolean }
