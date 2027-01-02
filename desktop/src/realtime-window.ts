import { BrowserWindow, screen, session } from 'electron'
import type { RendererTarget } from './renderer-target.js'
import { trackTrustedDocument } from './trusted-document.js'
import { barArgument, isRealtimeAction, realtimeChannels as channels, realtimeState, type RealtimeState } from './realtime-contract.js'
import { barUrl } from './realtime-bar.js'

function createBar(owner: BrowserWindow, preload: string) {
  const partition = session.fromPartition('shadow-realtime', { cache: false })
  partition.setPermissionCheckHandler(() => false)
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  partition.setDisplayMediaRequestHandler((_request, respond) => respond({}))
  const { workArea } = screen.getDisplayMatching(owner.getBounds())
  const width = Math.min(524, workArea.width), height = 46
  const bar = new BrowserWindow({
    width, height, x: workArea.x + Math.floor((workArea.width - width) / 2),
    y: workArea.y + Math.max(0, workArea.height - height - 36),
    frame: false, alwaysOnTop: true, skipTaskbar: true, show: false, backgroundColor: '#202020',
    resizable: false, minimizable: false, maximizable: false, fullscreenable: false, roundedCorners: false,
    webPreferences: {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false,
      preload, additionalArguments: [barArgument],
    },
  })
  bar.removeMenu()
  bar.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  bar.webContents.on('will-navigate', event => event.preventDefault())
  bar.webContents.on('will-attach-webview', event => event.preventDefault())
  return bar
}

export function installRealtimeWindow(owner: BrowserWindow, target: RendererTarget, preload: string) {
  const sender = owner.webContents
  // Scope both directions to their own WebContents, not the process-wide IPC bus.
  const ipc = sender.ipc
  let current: { bar: BrowserWindow; state: RealtimeState; ready: Promise<void> } | undefined
  function hide() {
    const previous = current
    current = undefined
    if (previous && !previous.bar.isDestroyed()) previous.bar.destroy()
  }
  const { trusted, stopTracking } = trackTrustedDocument(owner, target, hide)
  function notify(action: 'open' | 'stop' | 'hide') {
    if (owner.isDestroyed() || sender.isDestroyed() || !trusted({ sender, senderFrame: sender.mainFrame })) return
    if (action === 'open') {
      if (owner.isMinimized()) owner.restore()
      owner.show()
      owner.focus()
    }
    sender.send(channels.action, action)
  }
  function dismiss() {
    if (!current) return
    hide()
    notify('hide')
  }
  function update(state: RealtimeState) {
    if (!current) return
    current.state = state
    if (current.bar.isVisible()) current.bar.webContents.send(channels.state, state)
  }
  ipc.handle(channels.show, async (event, ...args) => {
    if (!trusted(event) || !owner.isVisible() || owner.isMinimized()) throw new Error('Expected visible trusted main window')
    const state = args.length === 1 && realtimeState(args[0])
    if (!state) throw new TypeError('Invalid realtime state')
    if (current) {
      update(state)
      return current.ready
    }
    const bar = createBar(owner, preload)
    const contents = bar.webContents
    const dismissBar = () => { if (current?.bar === bar) dismiss() }
    bar.once('closed', dismissBar)
    contents.once('render-process-gone', dismissBar)
    contents.once('preload-error', dismissBar)
    contents.ipc.on(channels.action, (source, ...values) => {
      if (current?.bar !== bar || source.sender !== contents || source.senderFrame !== contents.mainFrame
        || contents.mainFrame.url !== barUrl || values.length !== 1 || !isRealtimeAction(values[0])) return
      if (values[0] === 'hide') dismiss()
      else notify(values[0])
    })
    const ready = bar.loadURL(barUrl).then(() => {
      if (current?.bar !== bar) return
      contents.send(channels.state, current.state)
      bar.showInactive()
    }).catch(error => {
      if (current?.bar !== bar) return // Explicit hide while loading.
      hide()
      throw error
    })
    current = { bar, ready, state }
    return ready
  })
  ipc.on(channels.update, (event, ...args) => {
    if (!current || !trusted(event) || args.length !== 1) return
    const state = realtimeState(args[0])
    if (state) update(state)
  })
  ipc.on(channels.hide, (event, ...args) => { if (trusted(event) && !args.length) hide() })
  owner.on('close', dismiss) // Includes close-to-tray.
  owner.once('closed', stopTracking)
}
