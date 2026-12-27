import assert from 'node:assert/strict'
import test from 'node:test'
import { observeComposerMicrophoneGesture } from './composer-microphone-gesture.js'
import { createMediaCaptureApi } from './media-capture-preload.js'
import { MEDIA_CAPTURE_CHANNELS } from './media-capture-contract.js'

// Fake host event dispatch, not renderer-provided activation flags. Production
// observes native Event.isTrusted in the isolated preload world.
function host() {
  let now = 100, hidden = false, focused = true, enabled = true
  const listeners = new Map<string, Set<(event: any) => void>>()
  class Element {
    disabled = false
    dataset = { talkMouse: '', talkPreference: 'shadow.audio.talkShortcut:fixture' }
    shortcut = 'Control+Shift'
    stored: string | null = null
    getAttribute() { return this.shortcut }
    closest() { return this }
  }
  const button = new Element()
  const target = {
    Element,
    localStorage: { getItem: () => button.stored },
    addEventListener(type: string, cb: any) { const set = listeners.get(type) ?? new Set(); set.add(cb); listeners.set(type, set) },
    removeEventListener(type: string, cb: any) { listeners.get(type)?.delete(cb) },
  }
  const doc = { ...target, get hidden() { return hidden }, hasFocus: () => focused, querySelector: () => enabled ? button : null }
  const observed = observeComposerMicrophoneGesture(target as unknown as Window, doc as unknown as Document, () => now)
  const event = (type: string, extra: Record<string, unknown> = {}) => {
    const value = { type, isTrusted: true, button: 0, target: button, key: 'Shift', ctrlKey: true, shiftKey: true, ...extra }
    for (const cb of listeners.get(type) ?? []) cb(value)
  }
  return { observed, event, button, time: (value: number) => { now = value }, hide: () => { hidden = true; event('visibilitychange') }, blur: () => { focused = false; event('blur') }, disable: () => { enabled = false } }
}
const mic = { runId: 'composer-test', capabilities: ['microphone'] as const, durationMs: 65_000 }

test('composer approval accepts native click, touch down and exact modifier chord, single use without transient activation', async () => {
  for (const type of ['click', 'pointerdown', 'keydown']) {
    const h = host(), calls: unknown[][] = []
    const api = createMediaCaptureApi({ invoke: async (...args) => { calls.push(args); return { expiresAt: 65_100 } } }, () => false, h.observed.consume)
    await assert.rejects(api.arm(mic), /Start button/)
    h.event(type)
    await api.armComposerMicrophone!(mic)
    assert.deepEqual(calls, [[MEDIA_CAPTURE_CHANNELS.arm, mic]])
    await assert.rejects(api.armComposerMicrophone!(mic), /trusted composer gesture/)
    h.observed.dispose()
  }
})
test('composer approval never widens capability or duration and does not accept synthetic, repeat or conflicting chords', async () => {
  const h = host(), calls: unknown[] = []
  const api = createMediaCaptureApi({ invoke: async value => { calls.push(value); return {} } }, () => false, h.observed.consume)
  for (const extra of [{ isTrusted: false }, { repeat: true }, { isComposing: true }, { altKey: true }, { metaKey: true }, { key: 'P' }, { ctrlKey: false }, { shiftKey: false }]) {
    h.event('keydown', extra)
    await assert.rejects(api.armComposerMicrophone!(mic), /trusted composer gesture/)
  }
  h.event('click', { isTrusted: false }); assert.equal(h.observed.consume(), false)
  h.event('pointerdown', { button: 1 }); assert.equal(h.observed.consume(), false)
  h.button.disabled = true; h.event('click'); assert.equal(h.observed.consume(), false)
  h.disable(); h.event('keydown'); assert.equal(h.observed.consume(), false)
  for (const request of [{ ...mic, capabilities: ['camera'] as const }, { ...mic, capabilities: ['microphone', 'screen'] as const }, { ...mic, durationMs: 65_001 }]) {
    await assert.rejects(api.armComposerMicrophone!(request), /bounded microphone/)
  }
  assert.equal(calls.length, 0)
  h.observed.dispose()
})
test('unconsumed gestures expire, end on release/cancel/navigation/visibility/blur and cannot survive disposal', () => {
  for (const type of ['pointerup', 'pointercancel', 'keyup', 'pagehide']) {
    const h = host(); h.event('pointerdown'); h.event(type); assert.equal(h.observed.consume(), false); h.observed.dispose()
  }
  const h = host(); h.event('click'); h.time(1100); assert.equal(h.observed.consume(), false)
  h.event('keydown'); h.hide(); assert.equal(h.observed.consume(), false); h.observed.dispose()
  const other = host(); other.event('keydown'); other.blur(); assert.equal(other.observed.consume(), false); other.observed.dispose()
  const last = host(); last.event('click'); last.observed.dispose(); last.event('click'); assert.equal(last.observed.consume(), false)
})

test('custom approval requires a trusted exact shortcut matching both storage and active button', () => {
  const h = host()
  const key = { key: 'F8', shiftKey: false, ctrlKey: false }
  h.button.shortcut = 'F8'
  h.event('keydown', key); assert.equal(h.observed.consume(), false)
  h.button.stored = 'F8'
  for (const extra of [{ isTrusted: false }, { repeat: true }, { keyCode: 229 }, { isComposing: true }, { defaultPrevented: true }, { altKey: true }, { key: 'F9' }]) {
    h.event('keydown', { ...key, ...extra }); assert.equal(h.observed.consume(), false)
  }
  h.event('keydown'); assert.equal(h.observed.consume(), false)
  h.event('keydown', key); assert.equal(h.observed.consume(), true); assert.equal(h.observed.consume(), false)
  h.button.stored = ''
  h.event('keydown', key); assert.equal(h.observed.consume(), false)
  h.button.shortcut = h.button.stored = 'A'
  h.event('keydown', { ...key, key: 'a' }); assert.equal(h.observed.consume(), false)
  h.button.shortcut = h.button.stored = 'Control+Alt+M'
  h.event('keydown', { key: 'm', shiftKey: false, altKey: true }); assert.equal(h.observed.consume(), true)
  h.disable(); h.event('keydown', { key: 'm', shiftKey: false, altKey: true }); assert.equal(h.observed.consume(), false)
  h.observed.dispose()
})

test('only trusted bound side presses in an active composer approve one bounded microphone request', async () => {
  for (const button of [3, 4]) {
    const h = host()
    const down = (extra = {}) => h.event('mousedown', { button, ...extra })
    h.button.stored = `Mouse${button + 1}`
    down(); assert.equal(h.observed.consume(), false)
    h.button.dataset.talkMouse = h.button.stored
    for (const extra of [{ isTrusted: false }, { defaultPrevented: true }, { button: 7 - button }, { button: 0 }, { button: 2 }]) {
      down(extra); assert.equal(h.observed.consume(), false)
    }
    h.event('pointerdown', { button }); assert.equal(h.observed.consume(), false)
    down(); h.event('mouseup', { button }); assert.equal(h.observed.consume(), false)
    down(); h.time(1100); assert.equal(h.observed.consume(), false)
    const api = createMediaCaptureApi({ invoke: async () => ({ expiresAt: 66100 }) }, () => false, h.observed.consume)
    down(); await api.armComposerMicrophone!(mic)
    await assert.rejects(api.armComposerMicrophone!(mic), /trusted composer gesture/)
    down(); h.button.stored = ''; assert.equal(h.observed.consume(), false)
    down(); assert.equal(h.observed.consume(), false)
    h.button.stored = h.button.dataset.talkMouse
    down(); h.disable(); assert.equal(h.observed.consume(), false)
    down(); assert.equal(h.observed.consume(), false)
    h.observed.dispose()
  }
})
