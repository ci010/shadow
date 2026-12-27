import { sideShortcut, storedTalkShortcut, talkChord } from './composer-shortcut.js'

/** Isolated-world observer. Renderer flags/events are never evidence of consent.
 * Only the mic button and the exact, focused configured chord can authorize a
 * single microphone-only reservation. No tracks are opened by this observer.
 */
export function observeComposerMicrophoneGesture(
  win: Window,
  doc: Document,
  now: () => number = Date.now,
): { consume: () => boolean; dispose: () => void } {
  let expires = 0
  let side = ''
  const clear = () => { expires = 0; side = '' }
  function matches(binding: string, mouse: boolean) {
    const button = doc.querySelector<HTMLElement>('[data-composer-microphone][data-keyboard-active="true"]:not(:disabled)')
    const preference = button?.dataset.talkPreference
    if (!button || !preference?.startsWith('shadow.audio.talkShortcut:')) return false
    if ((mouse ? button.dataset.talkMouse : button.getAttribute('aria-keyshortcuts')) !== binding) return false
    try { return storedTalkShortcut(win.localStorage.getItem(preference)) === binding }
    catch { return false }
  }
  const available = () => doc.hasFocus() && !doc.hidden
  const observe = (event: Event) => {
    // Primary mouse presses already have a pointerdown approval; never mint a second one.
    const mouse = event.type === 'mousedown' ? sideShortcut((event as MouseEvent).button) : ''
    if (event.type === 'mousedown' && !mouse) return
    clear()
    if (!event.isTrusted || !available()) return
    if (mouse) {
      if (event.defaultPrevented || !matches(mouse, true)) return
      side = mouse
    } else if (event.type === 'keydown') {
      const key = event as KeyboardEvent
      if (key.repeat || key.defaultPrevented) return
      const chord = talkChord(key)
      if (!chord || !matches(chord, false)) return
    } else {
      const pointer = event as MouseEvent
      if (pointer.button !== 0 || !(event.target instanceof (win as Window & typeof globalThis).Element)) return
      const button = event.target.closest('[data-composer-microphone]') as HTMLButtonElement | null
      if (!button || button.disabled) return
    }
    expires = now() + 1000
  }
  const visibility = () => { if (doc.hidden) clear() }
  const start = ['pointerdown', 'mousedown', 'click', 'keydown'] as const
  const end = ['pointerup', 'mouseup', 'pointercancel', 'keyup', 'blur', 'pagehide'] as const
  for (const type of start) win.addEventListener(type, observe, true)
  for (const type of end) win.addEventListener(type, clear, true)
  doc.addEventListener('visibilitychange', visibility, true)
  return {
    consume: () => { const allowed = available() && expires > now() && (!side || matches(side, true)); clear(); return allowed },
    dispose: () => {
      clear()
      for (const type of start) win.removeEventListener(type, observe, true)
      for (const type of end) win.removeEventListener(type, clear, true)
      doc.removeEventListener('visibilitychange', visibility, true)
    },
  }
}
