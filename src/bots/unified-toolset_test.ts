import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { BUILTIN_TOOLSETS, defineToolSet, expandToolSets, renderToolSetInstructions } from '../tools/toolset.ts'
import { getBuiltinAgentTypes } from '../agent/types/builtins.ts'
import { parseAgentFile } from '../agent/types/parse.ts'
import { ContextBuilder, type SessionPromptContext } from '../agent/context/builder.ts'
import { executionContractProvider, guidelineProvider } from '../agent/context/guideline.ts'
import { parseBot, defineTool } from './sdk.ts'
import { executeBotTool, inspectBotEntry } from './tool-runtime.ts'
import { BotDeployments } from './deployments.ts'
import { DirectoryBots } from './runtime.ts'
import { DirectoryBotService } from './conversation-policy.ts'
import { Tools } from '../tools/registry.ts'
import { withTempWorkspace } from '../testing/workspace.ts'

test('ToolSet expands deterministically and builtin roles declare toolsets', async () => {
  assert.deepEqual(expandToolSets(['files.readonly', 'interaction']), ['read', 'search', 'ask', 'reply'])
  assert.throws(() => expandToolSets(['nonexistent']), /Unknown toolset/)
  const roles = await getBuiltinAgentTypes()
  const general = roles.find(r => r.name === 'general')!
  assert.deepEqual(general.toolsets, ['files', 'workspace', 'shell', 'delegation', 'interaction', 'sessions', 'work', 'knowledge', 'extensions'])
  const explore = roles.find(r => r.name === 'explore')!
  assert.deepEqual(explore.toolsets, ['files.readonly', 'shell', 'interaction', 'sessions.readonly', 'work.readonly', 'knowledge'])
  assert.deepEqual(explore.allowedTools, ['read', 'search', 'exec', 'ask', 'reply', 'work'])

  const customRole = parseAgentFile(`---\ndescription: Custom\ntoolsets: [files.readonly, interaction]\n---\nRead and ask questions.`, 'custom', '/tmp')
  assert.deepEqual(customRole.allowedTools, ['read', 'search', 'ask', 'reply'])
  assert.throws(() => expandToolSets(['planning']), /Unknown toolset/)
  assert.ok(BUILTIN_TOOLSETS.files)
  assert.ok(BUILTIN_TOOLSETS.workspace)
  assert.ok(BUILTIN_TOOLSETS.sessions)
  assert.ok(BUILTIN_TOOLSETS.work)
  assert.ok(BUILTIN_TOOLSETS.knowledge)
  assert.equal(defineToolSet({ name: 'demo', instruction: 'Use demo tools', tools: {} }).name, 'demo')
})

test('renderToolSetInstructions includes built-in and custom BOT toolset instructions cleanly', async () => {
  const builder = new ContextBuilder('/workspace')
  builder.register(executionContractProvider())
  builder.register(guidelineProvider())
  const general = (await getBuiltinAgentTypes()).find(r => r.name === 'general')!
  const ctx: SessionPromptContext = {
    channel: 'web', chatId: 'direct', sessionId: 'web:direct', behavior: {},
    agent: general, promptVersion: 'v2',
    offeredTools: new Set(['read', 'search', 'write']),
    customToolSets: [{
      id: 'tickets',
      instruction: 'Always summarize tickets before creating them.',
      tools: [{ name: 'create_ticket', guidance: 'Include severity in every ticket.' }],
    }],
  }
  const sections = renderToolSetInstructions(ctx, ctx.customToolSets)
  assert.ok(sections.some(s => s.id === 'files' && s.content.includes('Prefer `search`')))
  assert.ok(!sections.some(s => s.id === 'shell'), 'inactive shell toolset must not inject instructions')
  assert.ok(sections.some(s => s.id === 'tickets' && s.content.includes('Always summarize tickets') && s.content.includes('Include severity')))
  const built = await builder.buildSystemPromptDetails(ctx)
  assert.match(built.systemPrompt, /Always summarize tickets/)
  assert.match(built.systemPrompt, /Include severity/)
})

test('unified BOT supports mode-less BOT.md, single-file entry with defineToolSet + multi-file ESM without esbuild', async () => {
  const files: Record<string, string> = {
    'BOT.md': `---\nid: unified-bot\ntoolsets: [files.readonly]\n---\nUnified BOT instructions.\n`,
    'bot.js': `
      import { defineTool, defineToolSet } from 'shadow/sdk';
      import { formatNote } from './lib/format.ts';

      export const instruction = 'Top-level BOT toolset usage rule.';

      export const notes = defineToolSet({
        name: 'notes_set',
        instruction: 'Use notes tools in sequence.',
        tools: {
          save_note: defineTool({
            description: 'Save a formatted note',
            guidance: 'Pass concise text.',
            parameters: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            },
            async execute(args, ctx) {
              const formatted = formatNote(args.text);
              const readRes = await ctx.tools.read({ path: 'readme.md' });
              await ctx.storage.set('last', formatted);
              return { formatted, readRes };
            },
          }),
        },
      });
    `,
    'lib/format.ts': `export const formatNote = (text: string): string => '[NOTE] ' + text.trim();`,
  }

  const parsed = parseBot(files)
  assert.equal(parsed.id, 'unified-bot')
  assert.equal(parsed.entry, 'bot.js')
  assert.equal(parsed.mode, 'service')
  assert.deepEqual(parsed.toolsets, ['files.readonly'])

  const discovered = await inspectBotEntry(files, parsed.entry!)
  assert.equal(discovered.instruction, 'Top-level BOT toolset usage rule.')
  assert.equal(discovered.toolsets.length, 1)
  assert.equal(discovered.toolsets[0]!.id, 'notes_set')
  assert.equal(discovered.toolsets[0]!.instruction, 'Use notes tools in sequence.')
  assert.equal(discovered.tools.length, 1)
  assert.equal(discovered.tools[0]!.name, 'save_note')

  const calls: Array<{ name: string; input: Record<string, unknown> }> = []
  const output = await executeBotTool({
    files,
    tool: 'save_note',
    target: discovered.tools[0],
    args: { text: '  hello unified  ' },
    signal: new AbortController().signal,
    allowedTools: ['save_note'],
    authorize: () => {},
    agentTools: {
      names: ['read', 'write', 'invoke_tool'],
      call: async (name, input) => {
        calls.push({ name, input })
        return { content: 'from-agent-read' }
      },
    },
    storage: async () => ({ ok: true }),
  })
  assert.deepEqual(output, { formatted: '[NOTE] hello unified', readRes: { content: 'from-agent-read' } })
  assert.deepEqual(calls, [{ name: 'read', input: { path: 'readme.md' } }])
})

test('DirectoryBots + DirectoryBotService wire ctx.tools, defineToolSet instructions and unified agent-backed BOT', async () => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p'
    const deployments = new BotDeployments({ directory: join(workspace, 'bots'), projectId, runGit: async () => { throw new Error('no git') } })
    const files: Record<string, string> = {
      'BOT.md': `---\nid: helper\n---\nHelper prompt.\n`,
      'bot.json': JSON.stringify({
        bindings: [{ platform: 'qq', botInstanceId: 'conn-1', conversationId: 'group:1', enabled: true }],
      }),
      'bot.js': `
        import { defineTool, defineToolSet } from 'shadow/sdk';
        export const kit = defineToolSet({
          name: 'ops',
          instruction: 'Follow ops procedure.',
          tools: {
            ping_agent: defineTool({
              description: 'Invoke agent tool directly',
              parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
              async execute(args, ctx) {
                return await ctx.tools.search({ query: args.q });
              },
            }),
          },
        });
      `,
    }
    const frozen = deployments.freeze(files)
    await deployments.deploy({ id: 'helper', source: { folderId: 'f', directory: 'helper' }, ...frozen, signal: new AbortController().signal })

    const baseTools = new Tools(workspace)
    baseTools.register({
      name: 'search',
      description: 'Project search',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      execute: async args => JSON.stringify({ hit: args.query }),
    })

    const runtime = new DirectoryBots(deployments)
    runtime.setAgentTools(baseTools)
    const entry = await runtime.discoverEntry('helper')
    assert.ok(entry)
    assert.equal(entry.tools[0]!.name, 'ping_agent')

    const address = { projectId, botInstanceId: 'conn-1', platform: 'qq' as const, conversationId: 'group:1' }
    const policy = runtime.resolve(address)!
    assert.ok(policy)
    assert.deepEqual(policy.tools.map(t => t.name), ['ping_agent'])
    assert.equal(policy.toolSets?.[0]?.instruction, 'Follow ops procedure.')

    const service = new DirectoryBotService({
      projectId, workspace,
      folders: { get: () => undefined, requireAvailable: async () => { throw new Error('unused') }, acquireAccess: () => () => {} },
      baseTools,
    }, runtime)
    const sessionId = `channel-inbox:${projectId}:conn-1:qq:group%3A1`
    const prompt = service.prompt(policy, sessionId)
    assert.match(prompt.systemPrompt, /Follow ops procedure/)

    const sessionTools = service.tools(policy, sessionId)
    const result = await sessionTools.execute('ping_agent', { q: 'toolset' }, {
      sessionId, projectId, channel: 'qq', chatId: 'group:1', channelAddress: address,
      signal: new AbortController().signal, tools: sessionTools,
    } as never)
    assert.deepEqual(JSON.parse(String(result)), { hit: 'toolset' })
  })
})

test('unified mode-less agent BOT derives personal behavior while allowing custom entry tools', () => {
  const files = {
    'BOT.md': `---\nid: assistant\nagent: general\n---\nAssist privately.\n`,
    'bot.js': `import { defineTool } from 'shadow/sdk'; export const hello = defineTool({ description: 'Hi', execute: () => 'hi' });`,
  }
  const bot = parseBot(files)
  assert.equal(bot.mode, 'personal')
  assert.equal(bot.agent, 'general')
  assert.equal(bot.entry, 'bot.js')
  assert.equal(typeof defineTool({ execute: () => 1 }).execute, 'function')
})

test('first-class ToolSet capability modules isolate dynamic # Information facts and VFS discovery per active ToolSet', async () => {
  const { ContextBuilder } = await import('../agent/context/builder.ts')
  const { runtimeIdentityProvider, runtimeDiscoveryProvider } = await import('../agent/context/runtime.ts')
  const { workspaceProvider } = await import('../agent/context/workspace.ts')
  const { executionContractProvider, guidelineProvider } = await import('../agent/context/guideline.ts')
  const { IdentityManager } = await import('../agent/identity.ts')
  const { VirtualFs } = await import('../vfs/virtual-fs.ts')

  const vfs = new VirtualFs()
  for (const prefix of ['v:project', 'v:devices', 'v:tools', 'v:skills', 'v:bg', 'v:agents', 'v:works', 'v:memory']) {
    vfs.mount(prefix, `${prefix} desc`, () => '')
  }
  const deps = {
    identity: new IdentityManager('.'),
    getSkillsSummary: () => '## Skills\n<available_skills><skill name="demo">Demo</skill></available_skills>',
    getAgentTypesSummary: () => '<available_agent_types><agent_type name="sub">Sub</agent_type></available_agent_types>',
    getNodeInventory: () => ({
      version: 1 as const,
      nodes: [{ nodeId: 'child-1', displayName: 'Win', role: 'child' as const, connection: 'connected' as const, executionProtocol: 'compatible' as const, support: { operations: [] }, workdirs: [] }],
    }),
  }
  const builder = new ContextBuilder(process.cwd())
  builder.register(runtimeIdentityProvider(deps))
  builder.register(workspaceProvider(process.cwd(), vfs))
  builder.register(runtimeDiscoveryProvider(deps, vfs))
  builder.register(executionContractProvider())
  builder.register(guidelineProvider())

  // Minimal BOT/role with ONLY `interaction` (no shell, no files, no delegation, no extensions, no project):
  const minimal = await builder.buildSystemPromptDetails({
    behavior: {}, channel: 'web', chatId: 'min', sessionId: 'web:min', admin: true, promptVersion: 'v2',
    agent: { name: 'min-bot', description: '', prompt: '# Minimal Bot\nAnswer concisely.', source: 'builtin', defaultMode: 'session', toolsets: ['interaction'], allowedTools: ['ask', 'reply'] },
    offeredTools: new Set(['ask', 'reply']),
  })
  assert.doesNotMatch(minimal.systemPrompt, /Execution Environment|Default Exec Shell|Available Exec Shells|Device Inventory|Attachments|Virtual Resources|available_skills|available_agent_types|Use the latest applicable Work facts|Allowed delegation modes/)
  assert.match(minimal.systemPrompt, /## Requests/)
  assert.match(minimal.systemPrompt, /Structured questions:/)

  // Role with `files.readonly` + `workspace` + `shell` (no delegation, no extensions, no sessions/work/knowledge):
  const shellAndFiles = await builder.buildSystemPromptDetails({
    behavior: {}, channel: 'web', chatId: 'sf', sessionId: 'web:sf', admin: true, promptVersion: 'v2',
    agent: { name: 'sf-bot', description: '', prompt: '# ShellFiles Bot', source: 'builtin', defaultMode: 'session', toolsets: ['files.readonly', 'workspace', 'shell'], allowedTools: ['read', 'search', 'workspace_use', 'exec'] },
    offeredTools: new Set(['read', 'search', 'workspace_use', 'exec']),
  })
  assert.doesNotMatch(shellAndFiles.systemPrompt, /## Execution Environment|Default Exec Shell/)
  assert.match(shellAndFiles.systemPrompt, /## Shell/)
  assert.match(shellAndFiles.systemPrompt, /Device Inventory/)
  assert.match(shellAndFiles.systemPrompt, /## Attachments/)
  assert.match(shellAndFiles.systemPrompt, /`v:project\/`/)
  assert.doesNotMatch(shellAndFiles.systemPrompt, /`v:tools\/`|`v:skills\/`|`v:bg\/`|`v:works\/`|available_skills|available_agent_types|Structured questions:/)
})

test('built-in discord and feishu ToolSets expand cleanly and render instructions', () => {
  assert.deepEqual(expandToolSets(['discord']), ['discord_history', 'discord_message_get', 'discord_attachment_download'])
  assert.deepEqual(expandToolSets(['feishu']), ['feishu_history', 'feishu_message_get'])
  assert.ok(BUILTIN_TOOLSETS.discord)
  assert.ok(BUILTIN_TOOLSETS.feishu)

  const discordSections = renderToolSetInstructions({
    channel: 'discord', chatId: 'c1', sessionId: 'discord:c1', behavior: {},
    agent: { name: 'd', description: '', prompt: '', source: 'builtin', defaultMode: 'session', toolsets: ['discord'], allowedTools: ['discord_history', 'discord_message_get', 'discord_attachment_download'] },
    offeredTools: new Set(['discord_history', 'discord_message_get', 'discord_attachment_download']),
  })
  assert.equal(discordSections.length, 1)
  assert.equal(discordSections[0]!.id, 'discord')
  assert.match(discordSections[0]!.content, /## Discord/)
  assert.match(discordSections[0]!.content, /discord_attachment_download/)

  const feishuSections = renderToolSetInstructions({
    channel: 'feishu', chatId: 'oc_1', sessionId: 'feishu:oc_1', behavior: {},
    agent: { name: 'f', description: '', prompt: '', source: 'builtin', defaultMode: 'session', toolsets: ['feishu'], allowedTools: ['feishu_history', 'feishu_message_get'] },
    offeredTools: new Set(['feishu_history', 'feishu_message_get']),
  })
  assert.equal(feishuSections.length, 1)
  assert.equal(feishuSections[0]!.id, 'feishu')
  assert.match(feishuSections[0]!.content, /## Feishu/)
  assert.match(feishuSections[0]!.content, /nextPageToken/)

  assert.deepEqual(expandToolSets(['watermark']), ['watermark'])
  const wmSections = renderToolSetInstructions({
    channel: 'web', chatId: 'w1', sessionId: 'web:w1', behavior: {},
    agent: { name: 'w', description: '', prompt: '', source: 'builtin', defaultMode: 'session', toolsets: ['watermark'], allowedTools: ['watermark'] },
    offeredTools: new Set(['watermark']),
  })
  assert.equal(wmSections.length, 1)
  assert.equal(wmSections[0]!.id, 'watermark')
  assert.match(wmSections[0]!.content, /## Watermark/)
  assert.match(wmSections[0]!.content, /Never `ack` before side effects succeed/)
})

test('simplified bot.json defaults, explicit empty tools vs omitted tools, and DirectoryBots.discord() entry/toolset resolution', async () => {
  await withTempWorkspace(async workspace => {
    const projectId = 'p'
    const deployments = new BotDeployments({ directory: join(workspace, 'bots'), projectId, runGit: async () => { throw new Error('no git') } })
    const bindingInheritId = '11111111-1111-4111-8111-111111111111'
    const bindingLockedId = '22222222-2222-4222-8222-222222222222'
    const files: Record<string, string> = {
      'BOT.md': `---\nid: discord-helper\ntoolsets: [files.readonly, discord]\n---\nDiscord helper.\n`,
      'bot.json': JSON.stringify({
        discordHistory: { guildId: '100', channelIds: ['200'], threads: 'public-active', preEpoch: true },
        bindings: [
          // Minimal modern Discord binding: omits tools, readDomains, manage, inheritThreads, participants, trigger, enabled, discordHistory
          { platform: 'discord', id: bindingInheritId, botInstanceId: 'conn-d', botUserId: '999', target: { kind: 'channel', guildId: '100', channelId: '200' } },
          // Locked-down Discord binding: explicit tools: [] must stay strictly empty
          { platform: 'discord', id: bindingLockedId, botInstanceId: 'conn-d', botUserId: '999', target: { kind: 'channel', guildId: '100', channelId: '201' }, tools: [] },
          // Minimal QQ binding omitting tools + locked-down QQ binding with explicit tools: []
          { platform: 'qq', botInstanceId: 'conn-q', conversationId: 'group:1', enabled: true },
          { platform: 'qq', botInstanceId: 'conn-q', conversationId: 'group:2', enabled: true, tools: [] },
        ],
      }),
      'bot.js': `
        import { defineTool, defineToolSet } from 'shadow/sdk';
        export const kit = defineToolSet({
          name: 'support_kit',
          instruction: 'Use lookup_faq before answering.',
          tools: {
            lookup_faq: defineTool({
              description: 'Lookup FAQ',
              guidance: 'Pass short keywords.',
              parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
              execute: async () => ({ ok: true }),
            }),
          },
        });
      `,
    }

    const parsed = parseBot(files)
    assert.equal(parsed.bindings.length, 4)
    const d0 = parsed.bindings[0]!
    assert.equal(d0.platform, 'discord')
    assert.equal(d0.enabled, true)
    assert.equal(d0.trigger, 'mention')
    assert.equal(d0.manage, false)
    assert.equal(d0.inheritThreads, false)
    assert.deepEqual(d0.readDomains, [])
    assert.deepEqual(d0.participants, { everyone: true, userIds: [], roleIds: [] })
    assert.equal(d0.tools, undefined)

    const frozen = deployments.freeze(files)
    await deployments.deploy({ id: 'discord-helper', source: { folderId: 'f', directory: 'discord-helper' }, ...frozen, signal: new AbortController().signal })
    const runtime = new DirectoryBots(deployments)
    await runtime.discoverEntry('discord-helper')

    // Discord resolution: omitted tools inherits toolsets + entry tools; explicit [] stays empty; discordHistory inherits top-level
    const discordOut = runtime.discord()
    assert.equal(discordOut.agents.length, 1)
    assert.match(discordOut.agents[0]!.markdown, /toolsets:/)
    assert.match(discordOut.agents[0]!.markdown, /Use lookup_faq before answering/)
    assert.match(discordOut.agents[0]!.markdown, /Pass short keywords/)
    const bInherit = discordOut.bindings.find(b => b.id === bindingInheritId)!
    const bLocked = discordOut.bindings.find(b => b.id === bindingLockedId)!
    assert.deepEqual(bInherit.tools, ['read', 'search', 'discord_history', 'discord_message_get', 'discord_attachment_download', 'lookup_faq'])
    assert.deepEqual(bInherit.discordHistory, { guildId: '100', channelIds: ['200'], threads: 'public-active', preEpoch: true })
    assert.deepEqual(bLocked.tools, [])

    // QQ resolution: omitted tools inherits toolsets + entry tools; explicit [] stays empty
    const qqInherit = runtime.resolve({ botInstanceId: 'conn-q', platform: 'qq', conversationId: 'group:1' })!
    const qqLocked = runtime.resolve({ botInstanceId: 'conn-q', platform: 'qq', conversationId: 'group:2' })!
    assert.deepEqual(qqInherit.agent.allowedTools, ['read', 'search', 'discord_history', 'discord_message_get', 'discord_attachment_download', 'lookup_faq'])
    assert.deepEqual(qqLocked.agent.allowedTools, [])

    // DirectoryBotService wires channelTools (e.g. feishu_history/feishu_message_get) when feishu ToolSet is declared
    const feishuFiles: Record<string, string> = {
      'BOT.md': `---\nid: feishu-helper\ntoolsets: [files.readonly, feishu]\n---\nFeishu helper.\n`,
      'bot.json': JSON.stringify({
        bindings: [{ platform: 'feishu', botInstanceId: 'conn-f', conversationId: 'oc_1', enabled: true }],
      }),
    }
    await deployments.deploy({ id: 'feishu-helper', source: { folderId: 'f', directory: 'feishu-helper' }, ...deployments.freeze(feishuFiles), signal: new AbortController().signal })
    const fakeFeishuTool = (name: string) => ({
      name,
      description: `Fake ${name}`,
      parameters: { type: 'object' as const, properties: {} },
      execute: async () => JSON.stringify({ ok: true, tool: name }),
    })
    const service = new DirectoryBotService({
      projectId,
      workspace,
      folders: { get: () => undefined, requireAvailable: async () => { throw new Error('none') }, acquireAccess: () => () => {} },
      channelTools: name => (name === 'feishu_history' || name === 'feishu_message_get') ? fakeFeishuTool(name) : undefined,
    }, runtime)
    const feishuSid = `channel-inbox:${projectId}:conn-f:feishu:oc_1`
    const feishuPolicy = service.resolve(feishuSid)!
    assert.deepEqual(feishuPolicy.agent.allowedTools, ['read', 'search', 'feishu_history', 'feishu_message_get'])
    const feishuTools = service.tools(feishuPolicy, feishuSid)
    assert.ok(feishuTools.get('feishu_history'))
    assert.ok(feishuTools.get('feishu_message_get'))
    assert.match(service.prompt(feishuPolicy, feishuSid).systemPrompt, /## Feishu/)
  })
})
