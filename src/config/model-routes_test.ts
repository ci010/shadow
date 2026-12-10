import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ConfigSchema } from './schema.ts'
import { AppProviderConfigStore, ProjectConfigStore } from '../projects/config-store.ts'
import { appModelDefaultsPlugin } from './model-routes.ts'
import { projectConfigPlugin } from '../projects/config-routes.ts'
import { McpManager } from '../mcp/manager.ts'
import { McpConnection } from '../mcp/client.ts'

test('App defaults accept unset fields and reject unrelated settings without changing provider credentials', async () => {
  await withTempWorkspace(async root => {
    const configPath = join(root, 'app.json')
    await writeFile(configPath, JSON.stringify({ providers: { copilot: { apiKey: 'synthetic-private' } } }))
    const store = new AppProviderConfigStore({ configPath })
    const app = new Hono()
    appModelDefaultsPlugin(store)(app)
    const patch = (body: unknown) => app.request('/api/app/model-defaults', { method: 'PATCH', body: JSON.stringify(body) })
    for (const body of [{ workspace: root }, { providers: {} }, { model: '' }, { reasoningEffort: 'unknown' }, []]) {
      assert.equal((await patch(body)).status, 400)
    }
    const response = await patch({ model: 'gpt-6-astra@copilot', reasoningEffort: 'medium' })
    assert.equal(response.status, 200)
    assert.doesNotMatch(await response.text(), /synthetic-private|apiKey/)
    assert.equal((await patch({ model: null, reasoningEffort: null })).status, 200)
    assert.deepEqual((await (await app.request('/api/app/model-defaults')).json()).overrides, {})
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).providers.copilot.apiKey, 'synthetic-private')
  })
})

test('project config saves directly await MCP activation instead of observing filesystem changes', async t => {
  t.mock.method(McpConnection.prototype, 'connect', async () => {})
  t.mock.method(McpConnection.prototype, 'listTools', async () => [])
  t.mock.method(McpConnection.prototype, 'disconnect', async () => {})
  await withTempWorkspace(async root => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const catalog: string[][] = []
    const manager = new McpManager(async servers => {
      if (servers.length) { entered.resolve(); await release.promise }
      catalog.push(servers.map(server => server.name))
    })
    const store = new ProjectConfigStore({
      configPath: join(root, 'project.json'), home: join(root, 'home'),
      getSharedConfig: () => ConfigSchema.parse({}),
      onChanged: config => manager.load(config.mcp.servers),
    })
    await store.init()
    await manager.ensureLoaded()
    const app = new Hono()
    projectConfigPlugin(store)(app)
    const previous = await store.read()
    const saving = app.request('/api/config', {
      method: 'PATCH', body: JSON.stringify({ ...previous, mcp: { fixture: { command: 'synthetic-command' } } }),
    })
    await entered.promise
    assert.deepEqual(store.current().mcp.servers, [])
    release.resolve()
    assert.equal((await saving).status, 200)
    assert.deepEqual(catalog, [[], ['fixture']])
    await writeFile(store.configPath, JSON.stringify({ mcp: {} }))
    assert.deepEqual(store.current().mcp.servers.map(server => server.name), ['fixture'])
    assert.deepEqual(catalog, [[], ['fixture']])
    await manager.stop()
  })
})


test('App and Project context APIs accept only three choices and null inheritance', async () => {
  await withTempWorkspace(async root => {
    const configPath = join(root, 'app-context.json')
    await writeFile(configPath, '{}')
    const global = new AppProviderConfigStore({ configPath })
    const project = new ProjectConfigStore({ configPath: join(root, 'project-context.json'), home: join(root, 'home'), getSharedConfig: () => ConfigSchema.parse({}) })
    await project.init()
    const app = new Hono()
    appModelDefaultsPlugin(global)(app)
    projectConfigPlugin(project)(app)
    for (const path of ['/api/app/model-defaults', '/api/config/model-defaults']) {
      const patch = (contextWindow: unknown) => app.request(path, { method: 'PATCH', body: JSON.stringify({ contextWindow }) })
      for (const window of [0, 262144, 400000, '512000', false]) assert.equal((await patch(window)).status, 400)
      for (const window of [256000, 512000, 1000000]) {
        const result = await patch(window)
        assert.equal(result.status, 200)
        assert.equal((await result.json()).overrides.contextWindow, window)
      }
      assert.equal((await patch(null)).status, 200)
      assert.equal((await (await app.request(path)).json()).overrides.contextWindow, undefined)
    }
  })
})
test('App provider availability disables and re-enables configured providers while preserving credentials and excluding disabled providers from aggregation', async () => {
  const { createAggregatedProvider } = await import('../providers/factory.ts')
  await withTempWorkspace(async root => {
    const configPath = join(root, 'app-providers.json')
    await writeFile(configPath, JSON.stringify({
      agent: { model: 'gpt-4o@openai' },
      providers: {
        openai: { apiKey: 'synthetic-openai-key', name: 'OpenAI Main' },
        deepseek: { apiKey: 'synthetic-deepseek-key' },
      },
    }))
    const store = new AppProviderConfigStore({ configPath })
    const app = new Hono()
    appModelDefaultsPlugin(store)(app)

    const initial = await (await app.request('/api/app/providers-availability')).json()
    assert.deepEqual(initial, {
      providers: [
        { id: 'deepseek', type: 'deepseek', disabled: false },
        { id: 'openai', type: 'openai', name: 'OpenAI Main', disabled: false },
      ],
    })

    const disableRes = await app.request('/api/app/providers-availability/deepseek', {
      method: 'PATCH', body: JSON.stringify({ disabled: true }),
    })
    assert.equal(disableRes.status, 200)
    assert.deepEqual(await disableRes.json(), {
      providers: [
        { id: 'deepseek', type: 'deepseek', disabled: true },
        { id: 'openai', type: 'openai', name: 'OpenAI Main', disabled: false },
      ],
    })
    assert.equal(JSON.parse(await readFile(configPath, 'utf8')).providers.deepseek.apiKey, 'synthetic-deepseek-key')

    const parsedDisabled = ConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
    const aggregatedDisabled = createAggregatedProvider(parsedDisabled)
    assert.deepEqual(aggregatedDisabled.providerNames, ['openai'])

    const enableRes = await app.request('/api/app/providers-availability/deepseek', {
      method: 'PATCH', body: JSON.stringify({ disabled: false }),
    })
    assert.equal(enableRes.status, 200)
    const parsedEnabled = ConfigSchema.parse(JSON.parse(await readFile(configPath, 'utf8')))
    const aggregatedEnabled = createAggregatedProvider(parsedEnabled)
    assert.deepEqual(aggregatedEnabled.providerNames.sort(), ['deepseek', 'openai'])

    assert.equal((await app.request('/api/app/providers-availability/missing', {
      method: 'PATCH', body: JSON.stringify({ disabled: true }),
    })).status, 404)
    assert.equal((await app.request('/api/app/providers-availability/deepseek', {
      method: 'PATCH', body: JSON.stringify({ disabled: 'yes' }),
    })).status, 400)
  })
})
