import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { hasVisibleNewConversationOverlay, isNewConversationShortcut } from './new-conversation-shortcut.ts'

test('Ctrl/Cmd+N opens composition, ignoring IME, repeats, consumed and modified keystrokes', () => {
  const key = { key: 'n', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false,
    defaultPrevented: false, isComposing: false }
  assert.equal(isNewConversationShortcut(key), true)
  assert.equal(isNewConversationShortcut({ ...key, ctrlKey: false, metaKey: true, key: 'N' }), true)
  for (const override of [{ repeat: true }, { altKey: true }, { shiftKey: true }, { defaultPrevented: true },
    { ctrlKey: false }, { metaKey: true }, { isComposing: true }, { key: 'w' }]) {
    assert.equal(isNewConversationShortcut({ ...key, ...override }), false)
  }
})

test('hidden persistent dialogs do not block Ctrl+N; visible overlays still do', () => {
  const hidden = { getClientRects: () => ({ length: 0 } as DOMRectList) }
  const visible = { getClientRects: () => ({ length: 1 } as DOMRectList) }
  assert.equal(hasVisibleNewConversationOverlay([]), false)
  assert.equal(hasVisibleNewConversationOverlay([hidden]), false)
  assert.equal(hasVisibleNewConversationOverlay([hidden, visible]), true)
})

test('only the active workspace owns the new conversation shortcut', () => {
  const workspace = readFileSync(new URL('./components/ProjectsWorkspace.vue', import.meta.url), 'utf8')
  assert.match(workspace, /function newConversationKeydown[\s\S]*?event.preventDefault\(\)\s+openCompose\(\)/)
  assert.match(workspace, /creating.value \|\| hasVisibleNewConversationOverlay\(document.querySelectorAll/)
  assert.match(workspace, /aria-modal.*dialog\[open\].*role=.*menu/)
  assert.match(workspace, /!keyboardActive.value \|\| !props.visible/)
  assert.match(workspace, /onDeactivated\(\(\) => \{[^}]*keyboardActive.value = false; cancelHandoff\(\)/)
  assert.equal(workspace.match(/addEventListener\('keydown', newConversationKeydown\)/g)?.length, 1)
  assert.match(workspace, /removeEventListener\('keydown', newConversationKeydown\)/)
  for (const component of ['ProjectGroup', 'FoldersSidebar']) {
    assert.doesNotMatch(readFileSync(new URL(`./components/${component}.vue`, import.meta.url), 'utf8'), /addEventListener\('keydown'/)
  }
})
