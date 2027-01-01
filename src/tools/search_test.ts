import { requireToolText } from './tool.ts'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve, toNamespacedPath } from 'node:path'
import test from 'node:test'
import type { ExecutionContext } from './context.ts'
import { groupTools } from '../utils/tools-group.ts'
import { Tools, SessionTools } from './registry.ts'
import { SearchTool } from './search.ts'
import { ReadTool } from './read.ts'
import { detectRipgrep, GlobTool, GrepTool } from './ripgrep.ts'
import { VirtualFs } from '../vfs/virtual-fs.ts'
import { createMemoryHandler, createSessionsHandler } from '../vfs/mounts.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import type { Tool } from './tool.ts'
import { newPhysicalSessionId } from '../utils/paths.ts'

test('virtual glob and grep scope subdirectories, exact files, patterns and pagination without host fallback', async () => {
  const vfs = new VirtualFs()
  vfs.mount('v:memory', 'Memory', () => 'not used', () => [
    { name: 'root.md', content: 'needle root' },
    { name: 'nested/a.md', content: 'first\nneedle child' },
    { name: 'nested/deeper/b.txt', content: 'needle deeper' },
  ])
  vfs.mount('v:config', 'Read-only config', () => '')
  const search = new SearchTool('.', undefined, vfs)
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  assert.equal(await search.execute({ handler: 'glob', path: 'v:memory', query: '**/*.md' }, context), 'v:memory/nested/a.md\nv:memory/root.md')
  assert.equal(await search.execute({ handler: 'glob', path: 'v:memory/nested', query: '**/*.{md,txt}' }, context), 'v:memory/nested/a.md\nv:memory/nested/deeper/b.txt')
  assert.equal(await search.execute({ handler: 'glob', query: 'v:memory/nested/*.md' }, context), 'v:memory/nested/a.md')
  assert.equal(await search.execute({ handler: 'grep', path: 'v:memory/nested/a.md', query: 'needle' }, context), 'v:memory/nested/a.md:  Line 2: needle child')
  assert.doesNotMatch(await search.execute({ handler: 'grep', path: 'v:memory/nested', query: 'needle' }, context), /root.md|nested\/nested/)
  assert.equal(await search.execute({ handler: 'grep', path: 'v:memory', query: 'NEEDLE' }, context), 'No matches found')
  assert.equal(await search.execute({ handler: 'glob', path: 'v:memory', query: '**', limit: 1, offset: 2 }, context), 'v:memory/root.md')
  for (const space of ['glob:v:unknown', 'grep:v:config', 'glob:v:memory/../config']) {
    await assert.rejects(search.execute({ space, query: 'x' }, context), /virtual|Virtual/)
  }
  await assert.rejects(new SearchTool('.').execute({ handler: 'glob', path: 'v:memory', query: '**' }, context), /not configured/)
  await assert.rejects(search.execute({ handler: 'grep', path: 'v:memory', query: '[' }, context), /regular expression/)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(search.execute({ handler: 'glob', path: 'v:memory', query: '**' }, { ...context, signal: controller.signal }), { name: 'AbortError' })
})

test('virtual memory search reads the Project Home, not the session or registered folder', async () => {
  await withTempWorkspace(async home => {
    await mkdir(resolve(home, 'memory', 'nested'), { recursive: true })
    await mkdir(resolve(home, 'workdir'))
    await writeFile(resolve(home, 'memory', 'nested', 'lesson.md'), 'learned a useful lesson')
    await writeFile(resolve(home, 'workdir', 'lesson.md'), 'wrong workdir')
    const handlers = createMemoryHandler(home)
    const vfs = new VirtualFs()
    vfs.mount('v:memory', 'Memory', handlers.read, handlers.list)
    const context = { tools: new SessionTools(new Tools(home), home), cwd: resolve(home, 'workdir'), signal: new AbortController().signal } as unknown as ExecutionContext
    const search = new SearchTool(home, undefined, vfs)
    assert.match(await search.execute({ handler: 'grep', path: 'v:memory', query: 'useful' }, context), /v:memory\/nested\/lesson.md/)
    assert.equal(await search.execute({ handler: 'grep', path: 'v:memory', query: 'wrong' }, context), 'No matches found')
    assert.equal(await vfs.resolve('v:memory/nested/lesson.md', context), 'learned a useful lesson')
    assert.match(await vfs.resolve('v:memory/nested', context) ?? '', /nested\/lesson.md/)
  })
})

test('virtual session search includes earlier history while glob avoids loading transcripts', async () => {
  let historyReads = 0
  const handlers = createSessionsHandler({
    listSessions: () => [{ sessionId: 'web:one', segmentIndex: 0 }],
    getSessionState: () => ({ sessionId: 'web:one', segmentIndex: 0, config: {} }),
    getHistory: async (_id, query) => {
      historyReads++
      assert.equal(query?.maxMessages, Number.MAX_SAFE_INTEGER)
      return { messages: Array.from({ length: 60 }, (_, i) => ({ role: 'user' as const, content: i === 0 ? 'old needle' : 'recent' })), total: 60 }
    },
  })
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  const search = new SearchTool('.', undefined, vfs)
  assert.equal(await search.execute({ handler: 'glob', path: 'v:sessions', query: '*' }, context),
    'v:sessions/web:one\nv:sessions/web:one/edits\nv:sessions/web:one/files')
  assert.equal(historyReads, 0)
  const match = await search.execute({ handler: 'grep', path: 'v:sessions/web:one', query: 'old needle' }, context)
  assert.match(match, /old needle/)
  assert.equal(historyReads, 1)
  const line = Number(match.match(/Line (\d+):/)?.[1])
  assert.ok(line > 0)
  const page = await new ReadTool('.', vfs).execute({ path: 'v:sessions/web:one', offset: line, limit: 1 }, context)
  assert.match(requireToolText(page), /^old needle\n\n\[truncated:/)
  assert.doesNotMatch(requireToolText(page), /recent/)
})

test('root session grep loads only included histories in path order and counts beyond the page', async () => {
  const states: string[] = [], histories: string[] = []
  const controller = new AbortController()
  const handlers = createSessionsHandler({
    listSessions: () => ['web:z', 'web:skip', 'web:a'].map(sessionId => ({ sessionId, segmentIndex: 0 })),
    getSessionState: sessionId => {
      states.push(sessionId)
      return { sessionId, segmentIndex: 0, config: {} }
    },
    getHistory: async id => {
      histories.push(id)
      if (id === 'web:skip') controller.abort()
      return { total: 1, messages: [{ role: 'user', content: `hit ${id}\r\nhit again\n` }] }
    },
  })
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
  const context = { signal: controller.signal } as ExecutionContext
  const grep = new GrepTool('.', vfs)
  const args = { path: 'v:sessions/', pattern: '^hit ', limit: 1 }
  const deferred = await vfs.list(args.path, context, { deferContent: true })
  assert.deepEqual(deferred?.filter(entry => entry.loadContent).map(entry => entry.content), ['', '', ''])
  assert.equal(await grep.execute({ ...args, include: '*/files' }, context), 'No matches found')
  assert.deepEqual(states, [])
  assert.deepEqual(histories, [])
  const page = await grep.execute({ ...args, include: 'web:?', offset: 1 }, context)
  assert.match(page, /^v:sessions\/web:a:  Line \d+: hit again\n\(Showing 1 of 4 results; continue with offset: 2\.\)$/)
  assert.deepEqual(states, ['web:a', 'web:z'])
  assert.deepEqual(histories, states)
  histories.length = 0
  await assert.rejects(grep.execute(args, context), { name: 'AbortError' })
  assert.deepEqual(histories, ['web:a', 'web:skip'])
})

test('virtual grep preserves CRLF, trailing lines, notices and excluded warnings across deep pages', async () => {
  const vfs = new VirtualFs()
  vfs.mount('v:test', 'Test', () => '', () => [
    { name: 'lines', content: 'hit\r\n'.repeat(10000) },
    { name: 'other', content: 'hit', warning: 'partial' },
  ], undefined, undefined, 'notice\n')
  const grep = new GrepTool('.', vfs)
  const context = { signal: new AbortController().signal } as ExecutionContext
  const args = { path: 'v:test', pattern: '^(hit|)$', include: 'lines', limit: 2 }
  assert.equal(await grep.execute({ ...args, offset: 9999 }, context),
    'notice\nv:test/lines:  Line 10000: hit\nv:test/lines:  Line 10001: \nWarning: v:test/other: partial')
  assert.equal(await grep.execute({ ...args, offset: 10001 }, context),
    'notice\nNo results at this offset.\nWarning: v:test/other: partial')
})

for (const version of [1, 2] as const) {
  test(`physical session v${version} line ranges read the full segment with line-only paging`, async () => {
    const id = 'web:chat-00000000-0000-4000-8000-000000000008'
    const physicalId = newPhysicalSessionId(id, 8, version)
    const messages = Array.from({ length: 120 }, (_, i) => ({
      role: 'user' as const,
      content: `segment message ${i}\nline two ${i}`,
    }))
    const handlers = createSessionsHandler({
      listSessions: () => [{ sessionId: id, segmentIndex: 9 }],
      getSessionState: key => key === id
        ? { sessionId: id, segmentIndex: 9, config: {} } : null,
      getHistory: async (_key, query) => {
        assert.equal(query?.physicalId, physicalId)
        const offset = query.offset ?? 0
        return {
          total: messages.length,
          messages: query.pageSize === undefined ? messages : messages.slice(offset, offset + query.pageSize),
        }
      },
    })
    const vfs = new VirtualFs()
    vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
    const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
    const read = new ReadTool('.', vfs)
    const search = new SearchTool('.', undefined, vfs)
    const path = `v:sessions/${physicalId}`
    const first = requireToolText(await read.execute({ path, limit: 35 }, context))
    assert.match(first, /segment message 0\nline two 0/)
    assert.doesNotMatch(first, /segment message 100/)
    assert.equal(first.split('\n\n[truncated:')[0].split('\n').length, 35)
    const match = await search.execute({ handler: 'grep', path: path, query: '^line two 119$' }, context)
    const line = Number(match.match(/Line (\d+):/)?.[1])
    assert.ok(line > 100)
    assert.equal(requireToolText(await read.execute({ path, offset: line, limit: 1, flag: 'n' }, context)), `${line}  line two 119`)
    assert.equal(requireToolText(await read.execute({ path: path.replaceAll('/', '\\'), offset: line }, context)), 'line two 119')
    const recent = requireToolText(await read.execute({ path }, context))
    assert.match(recent, /segment message 119/)
    assert.doesNotMatch(recent, /segment message 0\n/)
    await assert.rejects(read.execute({ path: `${path}?index=0&page_size=35` }, context), /read.offset/)
    assert.equal(await search.execute({ handler: 'glob', path: 'v:sessions', query: '*' }, context),
      `v:sessions/${id}\nv:sessions/${id}/edits\nv:sessions/${id}/files`)
  })
}

test('physical session line views preserve missing-history, storage-error and abort failures', async () => {
  let failure: Error | undefined
  const handlers = createSessionsHandler({
    listSessions: () => [],
    getSessionState: () => null,
    getHistory: async () => {
      if (failure) throw failure
      return { messages: [], total: 0 }
    },
  })
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
  const controller = new AbortController()
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: controller.signal } as unknown as ExecutionContext
  const read = new ReadTool('.', vfs)
  const args = { path: 'v:sessions/web_missing-0', limit: 35 }
  await assert.rejects(read.execute(args, context), /Session search view not found/)
  failure = new Error('History storage unavailable')
  await assert.rejects(read.execute(args, context), failure)
  controller.abort()
  await assert.rejects(read.execute(args, context), { name: 'AbortError' })
})

test('file searches still use real paths and can match literal virtual-path text', async t => {
  if (!await detectRipgrep()) return t.skip('ripgrep is not installed')
  await mkdir(resolve('.tmp'), { recursive: true })
  const home = await mkdtemp(resolve('.tmp', 'search-files-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(resolve(home, 'memory'))
  await writeFile(resolve(home, 'memory', 'lesson.md'), 'Read v:tools for metadata.\n')
  const search = new SearchTool(home)
  const tools = new SessionTools(new Tools(home), home)
  const context = { tools, cwd: home, signal: new AbortController().signal } as unknown as ExecutionContext
  assert.match(await search.execute({ handler: 'glob', path: 'memory', query: '*.md' }, context), /lesson\.md/)
  assert.match(await search.execute({ handler: 'grep', include: '*.md', query: 'v:tools' }, context), /Read v:tools for metadata/)
  assert.match(await search.execute({ handler: 'grep', path: resolve(home, 'memory'), query: 'v:tools' }, context), /Read v:tools for metadata/)
  assert.match(await search.execute({ handler: 'grep', path: 'memory', include: '*.md', query: 'v:tools' }, context), /Read v:tools for metadata/)
  await writeFile(resolve(home, 'memory', 'two.md'), 'needle 1\nneedle 2\nneedle 3')
  const first = await search.execute({ handler: 'grep', path: 'memory', include: '*.md', query: 'needle', limit: 1 }, context)
  assert.match(first, /Line 1: needle 1[\s\S]*continue with offset: 1/)
  const second = await search.execute({ handler: 'grep', path: 'memory', query: 'needle', limit: 1, offset: 1 }, context)
  assert.match(second, /Line 2: needle 2/)
  assert.doesNotMatch(second, /needle 1|needle 3/)
  const glob = await search.execute({ handler: 'glob', path: 'memory', query: '*.md', limit: 1 }, context)
  assert.match(glob, /continue with offset: 1/)
  await assert.rejects(search.execute({ handler: 'grep', path: 'missing', query: 'x' }, context), /ripgrep search failed/)
  await assert.rejects(search.execute({ handler: 'grep', path: 'memory', query: '[' }, context), /ripgrep search failed/)
  await assert.rejects(search.execute({ handler: 'glob', path: 'missing', query: '*' }, context), /ripgrep search failed/)
})

test('search advertises the handler contract and concise virtual-path boundary', () => {
  const search = new SearchTool('.')
  assert.deepEqual(search.parameters.required, ['handler', 'query'])
  assert.equal('sources' in search.parameters.properties, false)
  assert.equal('instance' in search.parameters.properties, false)
  const [boundary, otio] = search.description.split(' Local .otio ')
  assert(boundary.length <= 180)
  assert.match(boundary, /without activating skills, connecting services or launching browsers/)
  assert.match(otio, /OTIO grep is literal, not regex/)
})

test('explicit roots cannot bypass remote scope or silently override another root', async () => {
  const search = new SearchTool('.')
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  const remote = { ...context, remoteWorkdir: {
    nodeId: 'remote', workdirId: 'opaque', get executor(): never { throw new Error('Must not execute') },
  } }
  for (const args of [
    { handler: 'grep', path: 'v:memory', query: 'x' },
  ]) await assert.rejects(search.execute(args, remote), /Virtual filesystem search is not configured/)
  assert.match(await search.execute({ space: 'grep:v:memory', path: 'src', query: 'x' }, context), /not both/)
  assert.match(await search.execute({ handler: 'web', path: 'src', query: 'x' }, context), /not configured/)
  assert.match(await search.execute({ handler: 'grep', include: resolve('src'), query: 'x' }, context), /put the search root in path/)
})

test('virtual search preserves continuation and warnings while physical search keeps generic truncation', async t => {
  await withTempWorkspace(async home => {
    const vfs = new VirtualFs()
    vfs.mount('v:memory', 'Memory', () => '', () => [
      { name: 'a.md', content: 'x'.repeat(200), warning: 'incomplete metadata' },
      { name: 'b.md', content: 'x' },
    ])
    const search = new SearchTool(home, undefined, vfs)
    const base = new Tools(home, 40)
    base.register(search)
    const tools = new SessionTools(base, home)
    const context = { tools, cwd: home, signal: new AbortController().signal } as unknown as ExecutionContext
    for (const args of [
      { handler: 'grep', path: 'v:memory', query: 'x' },
      { handler: 'glob', path: 'v:memory', query: '**' },
      { handler: 'glob', query: 'v:memory/**' },
      { handler: 'grep', path: 'v:memory', include: '*.md', query: 'x' },
      { handler: 'glob', path: 'v:memory', query: '**' },
    ]) {
      const result = requireToolText(await tools.execute('search', { ...args, limit: 1 }, context))
      assert.match(result, /continue with offset: 1/)
      assert.match(result, /Warning: v:memory\/a.md: incomplete metadata/)
      assert.doesNotMatch(result, /\[truncated:/)
    }
    t.mock.method(search, 'execute', async () => 'x'.repeat(200))
    const result = requireToolText(await tools.execute('search', { handler: 'grep', include: '*.md', query: 'x' }, context))
    assert.match(result, /\[truncated:/)
  })
})

test('unified search keeps web dispatch, file/web query validation and source errors', async t => {
  await mkdir(resolve('.tmp'), { recursive: true })
  const home = await mkdtemp(resolve('.tmp', 'search-dispatch-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const calls: Record<string, unknown>[] = []
  const web: Tool = {
    name: 'web', description: '', parameters: { type: 'object', properties: {} },
    execute: async args => { calls.push(args); return 'x'.repeat(13_000) },
  }
  const base = new Tools(home)
  base.register(new SearchTool(home, web))
  const tools = new SessionTools(base, home)
  const context = { tools, signal: new AbortController().signal } as unknown as ExecutionContext
  const result = await tools.execute('search', { handler: 'web', domain: 'example.com', query: 'docs' }, context)
  assert.deepEqual(calls, [{ query: 'docs site:example.com' }])
  assert.match(requireToolText(result), /\[truncated:/)
  for (const space of ['grep:*.ts', 'glob:src', 'web:']) {
    assert.match(requireToolText(await tools.execute('search', { space }, context)), /query must be a string/)
  }
  for (const space of ['tools:', 'skills:', 'sessions:', 'v:tools', 'unknown:']) {
    assert.match(requireToolText(await tools.execute('search', { space, query: '' }, context)), /handler must be a bare implementation/)
  }
})

test('file, web and virtual searches are parallel reads', () => {
  const base = new Tools('.')
  base.register(new SearchTool('.'))
  const calls = ['grep:*.ts', 'glob:src', 'web:', 'grep:v:tools', 'glob:v:skills', 'web:example.com']
    .map((space, i) => ({ id: String(i), name: 'search', arguments: { space, query: '' } }))
  const groups = groupTools(calls, base)
  assert.deepEqual(groups.map(group => ({ readonly: group.readonly, ids: group.calls.map(call => call.id) })), [
    { readonly: true, ids: ['0', '1', '2', '3', '4', '5'] },
  ])
  assert.equal(base.isReadonly('search'), true)
})

test('web search reports missing providers and request failures without local setup instructions', async () => {
  const tools = new SessionTools(new Tools('.'), '.')
  const context = { tools, signal: new AbortController().signal } as unknown as ExecutionContext
  assert.equal(
    await new SearchTool('.').execute({ handler: 'web', query: 'docs' }, context),
    'Error: web search is not configured for this search tool.',
  )
  const web: Tool = {
    name: 'web', description: '', parameters: { type: 'object', properties: {} },
    execute: async () => { throw new Error('Synthetic network failure') },
  }
  assert.equal(
    await new SearchTool('.', web).execute({ handler: 'web', query: 'docs' }, context),
    'Web search failed: Synthetic network failure\n\n' +
      'Check network access to the search provider and its service status, API credentials, and usage limits.',
  )
})

test('web search preserves cancellation rather than suggesting provider repairs', async () => {
  const controller = new AbortController()
  const tools = new SessionTools(new Tools('.'), '.')
  const context = { tools, signal: controller.signal } as unknown as ExecutionContext
  const web: Tool = {
    name: 'web', description: '', parameters: { type: 'object', properties: {} },
    execute: async () => {
      controller.abort()
      throw controller.signal.reason
    },
  }
  await assert.rejects(
    new SearchTool('.', web).execute({ handler: 'web', query: 'docs' }, context),
    { name: 'AbortError' },
  )
})


test('physical searches exclude OS artifacts even with explicit include globs', async t => {
  if (!await detectRipgrep()) return t.skip('ripgrep is not installed')
  await withTempWorkspace(async home => {
    await mkdir(resolve(home, 'nested'))
    const artifacts = ['.DS_Store']
    if (process.platform === 'win32') artifacts.push('nul', 'NUL.txt', 'CON', 'aux.log', 'COM1', 'LPT9.txt')
    for (const name of artifacts) {
      await writeFile(toNamespacedPath(resolve(home, 'nested', name)), 'artifact needle')
    }
    await writeFile(resolve(home, 'nested', 'normal.txt'), 'normal needle')
    await writeFile(resolve(home, 'nested', 'null.txt'), 'normal needle')
    const context = { tools: new SessionTools(new Tools(home), home), cwd: home, signal: new AbortController().signal } as unknown as ExecutionContext
    const search = new SearchTool(home)
    const matches = await search.execute({ handler: 'grep', query: 'needle', include: '*' }, context)
    assert.match(matches, /normal\.txt/)
    assert.match(matches, /null\.txt/)
    assert.doesNotMatch(matches, /artifact needle/)
    assert.equal(await search.execute({ handler: 'grep', query: 'artifact needle' }, context), 'No matches found')
    const files = await search.execute({ handler: 'glob', query: '**/*' }, context)
    assert.match(files, /normal\.txt/)
    for (const name of artifacts) assert.ok(!files.split(/\r?\n/).some(line => line.endsWith(`\\${name}`) || line.endsWith(`/${name}`)), `unexpected artifact: ${name}`)
  })
})

test('web search ignores file-only options with a warning and still dispatches the query', async () => {
  const calls: Record<string, unknown>[] = []
  const web: Tool = {
    name: 'web', description: '', parameters: { type: 'object', properties: {} },
    execute: async args => { calls.push(args); return 'search results' },
  }
  const search = new SearchTool('.', web)
  const context = { signal: new AbortController().signal } as unknown as ExecutionContext
  for (const options of [{ offset: 10 }, { limit: 5 }, { path: 'src', include: '*.ts', limit: 5, offset: 10 }]) {
    const args = { handler: 'web', domain: 'example.com', query: 'docs', ...options }
    const result = await search.execute(args, context)
    assert.match(result, /^Warning: web search ignores unsupported parameters:/)
    for (const key of Object.keys(options)) assert.ok(result.includes(key))
    assert.match(result, /Results are not filtered or paginated/)
    assert.match(result, /\n\nsearch results$/)
    assert.equal(args.query, 'docs')
  }
  assert.deepEqual(calls, Array(3).fill({ query: 'docs site:example.com' }))
  assert.equal(await search.execute({ handler: 'web', query: 'docs' }, context), 'search results')
  assert.match(await search.execute({ handler: 'grep', query: 'docs', offset: -1 }, context), /^Error: offset/)
  const failed = new SearchTool('.', { ...web, execute: async () => { throw new Error('provider unavailable') } })
  assert.match(await failed.execute({ handler: 'web', query: 'docs', offset: 10 }, context), /^Web search failed: provider unavailable/)
})


test('handler rejects overloaded selectors and exposes only unambiguous scope fields', async () => {
  const search = new SearchTool('.')
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  assert.equal('space' in search.parameters.properties, false)
  assert.deepEqual(search.parameters.properties.handler.enum, ['grep', 'glob', 'web', 'web:firecrawl', 'web:brave', 'web:exa', 'web:tavily', 'web:deepseek'])
  assert.ok(search.parameters.properties.domain)
  for (const handler of ['grep:v:tools', 'glob:src', 'web:example.com', 'grep:', 'gh', '', null, 1]) {
    assert.match(await search.execute({ handler, query: 'x' }, context), /handler must be a bare implementation name.*path.*domain/)
  }
  assert.match(await search.execute({ handler: 'grep', space: 'grep', query: 'x' }, context), /not both handler and legacy space/)
  assert.match(await search.execute({ handler: 'glob', domain: 'example.com', query: '*' }, context), /domain is supported only by web/)
  assert.equal(search.getChatTextDisplay({ handler: 'grep', path: 'v:tools', query: 'needle' }), '🔍 grep v:tools needle')
})

test('web domain is independent of handler and path, validates before invoking the provider', async () => {
  const queries: unknown[] = []
  const web: Tool = {
    name: 'web', description: '', parameters: { type: 'object', properties: {} },
    execute: async args => { queries.push(args.query); return 'results' },
  }
  const search = new SearchTool('.', web)
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  for (const domain of ['', 'https://example.com', 'example.com/path', 'site:example.com', 'example.com other.com', '-example.com', 'example..com', 123]) {
    assert.match(await search.execute({ handler: 'web', domain, query: 'docs' }, context), /domain must be a DNS domain/)
  }
  assert.deepEqual(queries, [])
  assert.equal(await search.execute({ handler: 'web', domain: 'docs.example.com', query: 'docs' }, context), 'results')
  assert.match(await search.execute({ handler: 'web', domain: 'example.com', path: 'src', query: 'docs' }, context), /Warning: web search ignores unsupported parameters: path/)
  assert.deepEqual(queries, ['docs site:docs.example.com', 'docs site:example.com'])
  assert.equal(search.getChatTextDisplay({ handler: 'web', domain: 'example.com', query: 'docs' }), '🔍 web example.com docs')
})

test('legacy space remains runtime-only for stored calls, with conflicting new scopes rejected', async () => {
  const vfs = new VirtualFs()
  vfs.mount('v:tools', 'Tools', () => 'needle', () => [{ name: 'contract', content: 'needle' }])
  const search = new SearchTool('.', undefined, vfs)
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  for (const handler of ['grep', 'glob']) {
    const query = handler === 'grep' ? 'needle' : '**'
    assert.equal(await search.execute({ space: `${handler}:v:tools`, query }, context), await search.execute({ handler, path: 'v:tools', query }, context))
  }
  assert.match(await search.execute({ space: 'web:example.com', domain: 'other.com', query: 'docs' }, context), /not both domain and legacy space/)
})


test('remote workdir virtual sessions and models stay on the control plane for read and search', async () => {
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', () => 'needle', () => [{ name: 'web:one', content: 'needle' }])
  const search = new SearchTool('.', undefined, vfs)
  const local = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  const context = {
    ...local,
    remoteWorkdir: { nodeId: 'remote', workdirId: 'opaque', get executor(): never { throw new Error('Must not forward virtual search to remote filesystem') } },
  }
  assert.equal(await search.execute({ handler: 'glob', path: 'v:sessions', query: '*' }, context), 'v:sessions/web:one')
  assert.match(await search.execute({ handler: 'grep', path: 'v:sessions', query: 'needle' }, context), /v:sessions\/web:one.*needle/)
  vfs.mount('v:models', 'Models', () => 'fixture model', () => [{ name: 'fixture', content: 'fixture model' }])
  const read = new ReadTool('.', vfs)
  assert.equal(await read.execute({ path: '/v:models/fixture' }, context), 'fixture model')
  assert.match(await search.execute({ handler: 'grep', path: 'v:models', query: 'fixture' }, context), /v:models\/fixture.*fixture model/)
  assert.equal(await search.execute({ handler: 'glob', query: '/v:models/*' }, context), 'v:models/fixture')
  await assert.rejects(search.execute({ handler: 'glob', query: '/v:models/*', workspace: 'device:remote' }, context), /Explicit Workspace selection/)
  const leased: ExecutionContext = { ...context, memoryAccess: { projectId: 'fixture', sessionId: 'web:fixture', epoch: 'fixture' } }
  await assert.rejects(search.execute({ handler: 'grep', path: 'v:models', query: 'fixture' }, leased), /Channel memory leases/)
  await assert.rejects(read.execute({ path: 'v:models/fixture' }, leased), /Channel memory leases/)
  await assert.rejects(search.execute({ handler: 'glob', path: 'v:unknown', query: '**' }, context), /Unknown virtual folder/)
  await assert.rejects(read.execute({ path: 'v:unknown' }, context), /Unknown virtual filesystem path/)
  await assert.rejects(new ReadTool('.').execute({ path: 'v:models' }, context), /Virtual filesystem read is not configured/)
  await assert.rejects(read.execute({ path: resolve('v:models/fixture') }, context), /Must not forward virtual search/)
  await assert.rejects(search.execute({ handler: 'grep', path: '.', query: 'fixture' }, context), /Must not forward virtual search/)
})

test('session overview/full paths share read and grep coordinates for logical and physical IDs', async () => {
  const logical = 'web:overview'
  const physical = newPhysicalSessionId(logical, 0, 2)
  const messages = [
    { role: 'system' as const, content: 'HIDDEN SYSTEM' },
    { role: 'user' as const, content: 'Outward question\nsecond line' },
    { role: 'user' as const, content: [{ type: 'text' as const, text: '<event type="tick" source="cron" event-id="1" />' }, { type: 'text' as const, text: 'HIDDEN EVENT' }] },
    { role: 'assistant' as const, content: 'Outward answer', tool_calls: [{ id: 'call-1', type: 'function' as const, function: { name: 'read', arguments: JSON.stringify({ path: 'v:skills/three-playground', secretArgument: 'x'.repeat(150000) }) } }] },
    { role: 'tool' as const, tool_call_id: 'call-1', content: 'secretResult'.repeat(15000) },
    { role: 'assistant' as const, content: 'Final outward answer' },
  ]
  const handlers = createSessionsHandler({
    listSessions: () => [{ sessionId: logical, segmentIndex: 0 }],
    getSessionState: key => key === logical ? { sessionId: logical, segmentIndex: 0, config: {} } : null,
    getHistory: async () => ({ messages, total: messages.length }),
  })
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  const read = new ReadTool('.', vfs)
  const search = new SearchTool('.', undefined, vfs)
  for (const id of [logical, physical]) {
    const path = `v:sessions/${id}/overview`
    const overview = requireToolText(await read.execute({ path }, context))
    assert.match(overview, /Outward question[\s\S]*read status=requested.*path="v:skills\/three-playground"[\s\S]*result for 4\.1.*status=success[\s\S]*Final outward answer/)
    assert.doesNotMatch(overview, /secretArgument|secretResult|HIDDEN/)
    assert.ok(overview.length < 1000)
    const match = await search.execute({ handler: 'grep', path, query: '^second line$' }, context)
    const line = Number(match.match(/Line (\d+):/)?.[1])
    assert.ok(line > 1)
    const page = requireToolText(await read.execute({ path, offset: line, limit: 1, flag: 'n' }, context))
    assert.match(page, new RegExp(`^${line}  second line\\n\\n\\[truncated:`))
    assert.doesNotMatch(page, /Outward answer/)
    assert.equal(await search.execute({ handler: 'glob', path, query: '**' }, context), path)
    const full = await vfs.list(`v:sessions/${id}/full`, context)
    const bare = await vfs.list(`v:sessions/${id}`, context)
    assert.equal((await vfs.list(path, context))?.[0].content, bare?.[0].content)
    assert.doesNotMatch(bare![0].content, /secretArgument|secretResult/)
    assert.equal(await handlers.read(`${id}`, context), bare![0].content)
    assert.match(full![0].content, /secretArgument/)
    assert.match(full![0].content, /secretResult/)
    await assert.rejects(read.execute({ path: `v:sessions/${id}?page_size=1`, offset: 1, limit: 1 }, context), /read.offset/)
    await assert.rejects(search.execute({ handler: 'grep', path: `v:sessions/${id}?index=0`, query: 'x' }, context), /read.offset/)
  }
})

test('overview drill-down targets isolate encoded tool-call IDs and survive logical rollover', async () => {
  const logical = 'web:call-target'
  const physical = newPhysicalSessionId(logical, 0, 2)
  let segmentIndex = 0
  const callId = 'call /?%:#one'
  const messages = [
    { role: 'assistant' as const, content: 'Running two reads', tool_calls: [
      { id: callId, type: 'function' as const, function: { name: 'read', arguments: '{"path":"selected.txt"}' } },
      { id: 'other', type: 'function' as const, function: { name: 'read', arguments: '{"path":"unrelated.txt"}' } },
    ] },
    { role: 'tool' as const, tool_call_id: 'other', content: 'unrelated-result' },
    { role: 'tool' as const, tool_call_id: callId, content: 'selected-result\nsecond result line' },
  ]
  const handlers = createSessionsHandler({
    listSessions: () => [{ sessionId: logical, segmentIndex }],
    getSessionState: key => key === logical ? { sessionId: logical, segmentIndex, physicalIdVersion: 2, config: {} } : null,
    getHistory: async (_key, query) => ({ messages: query?.physicalId === physical || segmentIndex === 0 ? messages : [], total: 3 }),
  })
  const vfs = new VirtualFs()
  vfs.mount('v:sessions', 'Sessions', handlers.read, handlers.list)
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  const read = new ReadTool('.', vfs)
  const search = new SearchTool('.', undefined, vfs)
  const overview = requireToolText(await read.execute({ path: `v:sessions/${logical}/overview`, offset: 1, limit: 100 }, context))
  const target = `v:sessions/${physical}/calls/${encodeURIComponent(callId)}`
  const shortTarget = overview.match(/v:sessions\/~[0-9a-f]{16}\/c\/1\.1/)?.[0]
  assert.ok(shortTarget, overview)
  const shortOverview = shortTarget.replace(/\/c\/1\.1$/, '/overview')
  const physicalOverview = `v:sessions/${physical}/overview`
  assert.equal(requireToolText(await read.execute({ path: shortOverview, offset: 2, limit: 8 }, context)), requireToolText(await read.execute({ path: physicalOverview, offset: 2, limit: 8 }, context)))
  await assert.rejects(read.execute({ path: shortTarget.replace(/~[0-9a-f]{16}/, '~bad') }, context), /Invalid physical session reference/)
  await assert.rejects(read.execute({ path: shortTarget.replace('/1.1', '/0.1') }, context), /Unknown tool call coordinate/)
  segmentIndex = 1
  const result = requireToolText(await read.execute({ path: shortTarget }, context))
  assert.equal(result, requireToolText(await read.execute({ path: target }, context)))
  await assert.rejects(read.execute({ path: shortTarget.replace('/1.1', '/99.1') }, context), /Unknown tool call coordinate/)
  await assert.rejects(read.execute({ path: shortTarget.replace(/~[0-9a-f]{16}/, '~0000000000000000') }, context), /Unknown or ambiguous/)
  assert.match(result, /selected.txt[\s\S]*selected-result/)
  assert.doesNotMatch(result, /unrelated.txt|unrelated-result|\[call other\]/)
  const match = await search.execute({ handler: 'grep', path: shortTarget, query: '^second result line$' }, context)
  const line = Number(match.match(/Line (\d+):/)?.[1])
  assert.ok(line > 0)
  assert.equal(requireToolText(await read.execute({ path: shortTarget, offset: line, limit: 1 }, context)), 'second result line')
  await assert.rejects(read.execute({ path: `v:sessions/${physical}/calls/missing` }, context), /Unknown tool call/)
  await assert.rejects(read.execute({ path: `v:sessions/${logical}/calls/other`, offset: 1, limit: 1 }, context), /physical session ID/)
})


test('remote workdir web search uses the configured provider without remote filesystem access', async () => {
  const context = {
    tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal,
    remoteWorkdir: { nodeId: 'remote', workdirId: 'opaque',
      get executor(): never { throw new Error('Web search must not access the remote executor') },
    },
  } as unknown as ExecutionContext
  const queries: unknown[] = []
  const provider: Tool = {
    name: 'web', description: '', parameters: { type: 'object', properties: {} },
    execute: async args => { queries.push(args); return 'web results' },
  }
  const search = new SearchTool('.', provider)
  assert.equal(await search.execute({ handler: 'web', query: 'docs', domain: 'example.com' }, context), 'web results')
  assert.equal(await search.execute({ space: 'web', query: 'legacy' }, context), 'web results')
  assert.deepEqual(queries, [{ query: 'docs site:example.com' }, { query: 'legacy' }])
  assert.match(await new SearchTool('.').execute({ handler: 'web', query: 'docs' }, context), /web search is not configured/)
  await assert.rejects(search.execute({ handler: 'web', query: 'docs', folder: 'remote' }, context), /Explicit Workspace selection/)
})

test('web search identifies the routed handler and configured alternatives on success and failure', async t => {
  const { createLiveWebSearchTool } = await import('./web-provider.ts')
  const request = t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    if (String(url).includes('firecrawl')) return new Response('quota exhausted', { status: 429 })
    if (String(url).includes('deepseek')) return Response.json({ results: [] })
    throw new Error('network unavailable')
  })
  let config = { firecrawlApiKey: 'synthetic-firecrawl', exaApiKey: 'synthetic-exa', braveApiKey: '  ' }
  const search = new SearchTool('.', createLiveWebSearchTool(() => config, () => ({ alias: { type: 'deepseek', apiKey: 'synthetic-deepseek' } })))
  const context = { tools: new SessionTools(new Tools('.'), '.'), signal: new AbortController().signal } as unknown as ExecutionContext
  const run = (handler: string) => search.execute({ handler, query: 'docs' }, context)
  const failure = await run('web')
  assert.match(failure, /^Error:.*429/)
  assert.match(failure, /Web search handler: web:firecrawl\nConfigured web search handlers: web:firecrawl, web:exa, web:deepseek$/)
  assert.equal(request.mock.callCount(), 1)
  assert.match(await run('web:deepseek'), /^Web search handler: web:deepseek[\s\S]*No results found\./)
  const thrown = await run('web:exa')
  assert.match(thrown, /^Error:[\s\S]*Web search handler: web:exa/)
  assert.match(thrown, /Configured web search handlers: web:firecrawl, web:exa, web:deepseek$/)
  assert.match(await run('web:brave'), /No search was sent/)
  assert.equal(request.mock.callCount(), 3)
  config = { ...config, firecrawlApiKey: '' }
  assert.match(await run('web:deepseek'), /Configured web search handlers: web:exa, web:deepseek\n/)
})
