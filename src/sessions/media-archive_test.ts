import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeAssistantMediaContent } from './media-archive.ts'

test('archives temp MEDIA files into session uploads/archived and rewrites content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shadow-media-archive-'))
  try {
    const tempDir = join(root, 'tmp-root')
    const sessionDataDir = join(root, 'session-data')
    const workdirPath = join(root, 'workdir')
    const outsideDir = join(root, 'outside')
    await Promise.all([
      import('node:fs/promises').then(fs => fs.mkdir(tempDir, { recursive: true })),
      import('node:fs/promises').then(fs => fs.mkdir(sessionDataDir, { recursive: true })),
      import('node:fs/promises').then(fs => fs.mkdir(workdirPath, { recursive: true })),
      import('node:fs/promises').then(fs => fs.mkdir(outsideDir, { recursive: true })),
    ])

    const tempPng = join(tempDir, 'xmcl-agent-ui-verify.png')
    const workdirPng = join(workdirPath, 'in-workdir.png')
    const outsidePng = join(outsideDir, 'secret.png')
    const escapingLink = join(tempDir, 'escape.png')
    await writeFile(tempPng, Buffer.from('fake-png-bytes'))
    await writeFile(workdirPng, Buffer.from('workdir-bytes'))
    await writeFile(outsidePng, Buffer.from('outside-bytes'))
    await symlink(outsidePng, escapingLink)

    const content = [
      '真实截屏如下：',
      `MEDIA:${tempPng}`,
      `MEDIA:${workdirPng}`,
      `MEDIA:${outsidePng}`,
      `MEDIA:${escapingLink}`,
      '```text',
      `MEDIA:${tempPng}`,
      '```',
    ].join('\n')

    const rewritten = await normalizeAssistantMediaContent(
      content,
      {
        sessionDataDir,
        workdir: { locality: 'local', available: true, path: workdirPath, workdir: { version: 2, nodeId: 'main', workdirId: 'session' } },
      },
      undefined,
      { tempRoots: [tempDir] },
    )

    const lines = rewritten.split('\n')
    assert.match(lines[1]!, /^MEDIA:uploads\/archived\/[a-f0-9]{12}-xmcl-agent-ui-verify\.png$/)
    assert.equal(lines[2], `MEDIA:${workdirPng}`)
    assert.equal(lines[3], `MEDIA:${outsidePng}`)
    assert.equal(lines[4], `MEDIA:${escapingLink}`)
    assert.equal(lines[6], `MEDIA:${tempPng}`)

    const relArchived = lines[1]!.slice('MEDIA:'.length)
    const archivedBytes = await readFile(join(sessionDataDir, relArchived))
    assert.deepEqual(archivedBytes, Buffer.from('fake-png-bytes'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
