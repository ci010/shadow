import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { assertRemoteChatMedia, appendChatAttachments, clipboardChatFiles, uploadChatAttachments } from './chat-attachments.ts'

test('first pasted image in a remote draft and existing session uses Main upload, not Child files', async () => {
  const file = new File(['fixture'], 'paste.png', { type: 'image/png' })
  const files = clipboardChatFiles({ items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] })
  assertRemoteChatMedia(files)
  const attachments = appendChatAttachments([], files, { createObjectUrl: () => 'blob:fixture' })
  for (const id of ['prepared-remote-draft', 'existing-remote']) {
    const uploaded = await uploadChatAttachments('http://fixture/projects/p/', id, attachments, new AbortController().signal, async (url, init) => {
      assert.equal(String(url), 'http://fixture/projects/p/api/chat/upload')
      const form = init!.body as FormData
      assert.equal(form.get('chatId'), id)
      assert.equal((form.get('file') as File).name, 'paste.png')
      assert.equal(form.has('workdir'), false)
      return Response.json({ path: `/main/session/${id}/uploads/image.png` })
    })
    assert.equal(uploaded[0].kind, 'image')
  }
  assert.throws(() => assertRemoteChatMedia([new File(['text'], 'note.txt')]), /audio and video only/)
  assert.throws(() => assertRemoteChatMedia([new File(['svg'], 'image.svg', { type: 'image/svg+xml' })]), /audio and video only/)
  const source = await readFile(new URL('./components/ChatTab.vue', import.meta.url), 'utf8')
  assert.match(source, /const canAttachFiles = computed\(\(\) => .*typeof File/)
  assert.doesNotMatch(source.match(/const canAttachFiles = .*/)?.[0] ?? '', /!remoteConversation/)
  assert.ok(source.indexOf('await captureDraft.prepare(controller.signal)') < source.indexOf('const uploadedAttachments = retry'))
  assert.match(source, /attachments.some\(item => !isRemoteChatMedia\(item.file\)\)/)
})

test('large media uses raw upload with an encoded filename and parent scope', async () => {
  const file = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'a&b #1.mp4')
  assertRemoteChatMedia([file])
  const attachments = appendChatAttachments([], [file])
  const result = await uploadChatAttachments('http://fixture/projects/p/', 'fork', attachments,
    new AbortController().signal, async (url, init) => {
      const target = new URL(String(url))
      assert.equal(target.pathname, '/projects/p/api/chat/upload')
      assert.equal(target.searchParams.get('file'), file.name)
      assert.equal(target.searchParams.get('chatId'), 'fork')
      assert.equal(target.searchParams.get('parentSessionId'), 'web:parent')
      assert.equal(init?.body, file)
      assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/octet-stream')
      return Response.json({ path: '/main/fork/uploads/clip.mp4' })
    }, 'web:parent')
  assert.equal(result[0].path, '/main/fork/uploads/clip.mp4')
})
