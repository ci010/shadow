import type { PowerMonitor } from 'electron'
import type { WindowControlTarget, WindowControlsIpc } from './window-controls.js'

export const PRESENCE_CHANNEL = 'shadow:presence:system'
type DisplayState = 'attached' | 'headless' | 'unknown'
type DisplaySource = { getAllDisplays(): ReadonlyArray<{ id: number }> }
export interface SystemPresence { idleSeconds: number; locked: boolean | null; display?: DisplayState }

/** OS display topology only; never forward display IDs, names or coordinates. */
function displayState(screen?: DisplaySource): DisplayState {
  if (!screen) return 'unknown'
  try {
    const displays = screen.getAllDisplays()
    if (!displays.length) return 'headless'
    // Electron -1 is invalid and -10 is a synthetic unified desktop.
    return displays.some(({ id }) => Number.isInteger(id) && id !== -1 && id !== -10) ? 'attached' : 'unknown'
  } catch { return 'unknown' }
}
export interface DesktopPresenceApi { system(): Promise<SystemPresence> }

/** Only coarse OS state. Never register global input hooks or read key contents. */
export function installPresence(ipc: WindowControlsIpc, window: Pick<WindowControlTarget, 'webContents' | 'isDestroyed' | 'once'>,
  monitor: Pick<PowerMonitor, 'getSystemIdleTime' | 'getSystemIdleState' | 'on' | 'removeListener'>, platform = process.platform,
  screen?: DisplaySource): () => void {
  // No invented startup unlock: use the idle-state query until a lock event is known.
  let locked: boolean | null = null
  const lock = () => { locked = true }
  const unlock = () => { locked = false }
  monitor.on('lock-screen', lock)
  monitor.on('unlock-screen', unlock)
  ipc.handle(PRESENCE_CHANNEL, (event, ...args) => {
    if (args.length || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame) throw new TypeError('Presence requires the owning window')
    const idleSeconds = monitor.getSystemIdleTime()
    const state = monitor.getSystemIdleState(120)
    const currentLock = locked ?? (state === 'locked' ? true : state === 'active' || state === 'idle' ? false : null)
    return { idleSeconds, locked: platform === 'darwin' || platform === 'win32' ? currentLock : null,
      display: displayState(screen) }
  })
  const dispose = () => {
    ipc.removeHandler(PRESENCE_CHANNEL)
    monitor.removeListener('lock-screen', lock)
    monitor.removeListener('unlock-screen', unlock)
  }
  window.once('closed', dispose)
  return dispose
}
