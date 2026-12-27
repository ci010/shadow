import { contextBridge, ipcRenderer } from 'electron'
import { createMediaCaptureApi } from '../../src/media-capture-preload.js'
import { observeComposerMicrophoneGesture } from '../../src/composer-microphone-gesture.js'

const mediaCapture = createMediaCaptureApi(
  ipcRenderer,
  () => navigator.userActivation.isActive,
  observeComposerMicrophoneGesture(window, document).consume,
)
contextBridge.exposeInMainWorld('mediaCapture', mediaCapture)
contextBridge.exposeInMainWorld('shadowDesktop', Object.freeze({ mediaCapture }))
