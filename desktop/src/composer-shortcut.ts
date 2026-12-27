/** Pure shortcut policy shared by the renderer and the isolated preload.
 * Keyboard bindings use aria-keyshortcuts names. Mouse bindings never go in ARIA key metadata. */
export function sideShortcut(button: number) {
  return button === 3 ? 'Mouse4' : button === 4 ? 'Mouse5' : ''
}

export function isSideShortcut(value: string): value is 'Mouse4' | 'Mouse5' {
  return value === 'Mouse4' || value === 'Mouse5'
}

export const DEFAULT_TALK_SHORTCUT = 'Control+Shift'
const modifiers = ['Control', 'Alt', 'Shift', 'Meta']
const functionKey = /^F(?:8|9|1[3-9]|2[0-4])$/

export function validTalkShortcut(value: string): boolean {
  if (isSideShortcut(value)) return true
  if (!value || value.startsWith('+')) return false
  const parts = value.split('+')
  const primary = modifiers.includes(parts.at(-1)!) ? undefined : parts.pop()!
  if (modifiers.filter(name => parts.includes(name)).join('+') !== parts.join('+')) return false
  if (primary === undefined) return parts.length >= 2
  if (functionKey.test(primary)) return true
  // Avoid plain text (including Shift+letter), editing, navigation, app and
  // browser accelerators. Option alone can also produce text on macOS.
  if (!/^(?:[A-Z0-9]|Space)$/.test(primary)) return false
  if (!parts.includes('Control') && !parts.includes('Meta')) return false
  // Reserve Ctrl/Meta+Space for input switching and system search. Most
  // Ctrl/Meta(+Shift) letters are already taken, so opt in conservatively.
  if (parts.length === 1) return value === 'Control+M'
  if (parts.includes('Alt')) return true
  return ['M', 'U', 'Y', 'Space'].includes(primary)
}

export function storedTalkShortcut(value: string | null): string {
  if (value === null) return DEFAULT_TALK_SHORTCUT
  return validTalkShortcut(value) ? value : ''
}

export function talkKey(event: KeyboardEvent): string {
  if (modifiers.includes(event.key)) return event.key
  if (event.key === ' ') return 'Space'
  if (/^(Key[A-Z]|Digit[0-9])$/.test(event.code)) return event.code.slice(-1)
  return event.key.length === 1 ? event.key.toUpperCase() : event.key
}

export function talkChord(event: KeyboardEvent): string {
  if (event.isComposing || event.keyCode === 229 || event.getModifierState?.('AltGraph') || event.key === 'Dead') return ''
  const flags = [event.ctrlKey, event.altKey, event.shiftKey, event.metaKey]
  const parts = modifiers.filter((_, i) => flags[i])
  const key = talkKey(event)
  if (modifiers.includes(key)) {
    if (!parts.includes(key)) return ''
  } else {
    if (!/^(?:[A-Z0-9]|Space)$/.test(key) && !functionKey.test(key)) return ''
    parts.push(key)
  }
  return parts.join('+')
}
