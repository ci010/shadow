import { desktopMediaKey, verifyMediaReveal } from './media-reveal-key.js'
import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { BrowserWindow, IpcMain } from 'electron'
import { FILE_EXPLORER_CHANNEL } from './file-explorer-contract.js'
import { trackTrustedDocument } from './trusted-document.js'
import type { RendererTarget } from './renderer-target.js'

export function installFileExplorer(
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>,
  window: BrowserWindow,
  target: RendererTarget,
  show: (path: string) => void,
): () => void {
  const { trusted, stopTracking } = trackTrustedDocument(window, target)
  ipc.handle(FILE_EXPLORER_CHANNEL, async (event, ...args: unknown[]) => {
    if (!trusted(event)) throw new TypeError('File explorer requires the trusted Main window')
    const input = args[0]
    if (args.length === 1 && input && typeof input === 'object') {
      const { proof, reveal } = input as { proof?: unknown; reveal?: unknown }
      if (!verifyMediaReveal(proof, desktopMediaKey) || !isAbsolute(proof.path)) return false
      if (reveal === false) return true
      if (reveal !== true) return false
      await stat(proof.path)
      if (!trusted(event)) throw new TypeError('File explorer window is no longer available')
      show(proof.path)
      return true
    }
    const path = input
    if (args.length !== 1 || typeof path !== 'string' || path.length > 32_768
      || path.includes('\0') || !isAbsolute(path)) throw new TypeError('Invalid file explorer path')
    await stat(path)
    if (!trusted(event)) throw new TypeError('File explorer window is no longer available')
    show(path)
  })
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    stopTracking()
    ipc.removeHandler(FILE_EXPLORER_CHANNEL)
    window.removeListener('closed', dispose)
  }
  window.once('closed', dispose)
  return dispose
}
