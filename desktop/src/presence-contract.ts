export const PRESENCE_CHANNEL = 'shadow:presence:system'
type DisplayState = 'attached' | 'headless' | 'unknown'
export interface SystemPresence { idleSeconds: number; locked: boolean | null; display?: DisplayState }

export interface DesktopPresenceApi { system(): Promise<SystemPresence> }
