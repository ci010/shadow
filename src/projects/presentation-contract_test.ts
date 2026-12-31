import assert from 'node:assert/strict'
import test from 'node:test'
import { homeChatTargets } from './presentation-contract.ts'

const sessionIds = ['web:chat-1', 'web:chat-12345678-abcd-4321-9876-123456789abc']

test('Home allows a bare session prefix in prose without changing ordinal targets', () => {
  for (const text of [
    '前缀是 web:chat-，打开 @chat[1]。',
    '参见 @chat[1]，前缀为 `web:chat-`。',
    '@chat[1] 的前缀是 web:chat-',
    'web:chat- 是前缀，见 @chat[1]',
  ]) assert.deepEqual(homeChatTargets(text, sessionIds), [sessionIds[0]], text)
  assert.deepEqual(homeChatTargets('前缀是 web:chat-。', sessionIds), [])
})

test('Home rejects raw session IDs, links and invalid ordinals even alongside a valid reference', () => {
  for (const invalid of [
    ...sessionIds, '`web:chat-abc123def456`', '会话WEB:CHAT-9。', 'web:chat-_legacy', 'web:chat--old',
    'https://example.invalid', '[link](/relative)', 'mailto:test@example.invalid',
    '@chat[0]', '@chat[3]', '@chat[01]',
  ]) assert.equal(homeChatTargets(`@chat[1] ${invalid}`, sessionIds), undefined, invalid)
})
