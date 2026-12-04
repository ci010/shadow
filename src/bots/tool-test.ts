import { expandToolSets } from '../tools/toolset.ts'
import { discordHistoryArguments, discordMessageArguments, discordAttachmentArguments, feishuHistoryArguments, feishuMessageArguments } from '../channels/operations.ts'
import { BotSensitiveCache } from './sensitive.ts'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { executeBotTool, inspectBotEntry } from './tool-runtime.ts'
import { parseBot } from './sdk.ts'
import { conversationBindingKey } from './contracts.ts'

export const botToolTestSchema = z.object({
  action: z.literal('test'), folderId: z.string().min(1).max(128), directory: z.string().max(1024).default(''),
  revision: z.string().min(1).max(128), binding: z.string().min(1).max(1024), tool: z.string().min(1).max(128),
  cases: z.array(z.object({ name: z.string().min(1).max(160), args: z.record(z.unknown()),
    responses: z.record(z.unknown()).default({}), expected: z.unknown(),
  }).strict()).min(1).max(12),
}).strict()

/** No real host callbacks are reachable from this runner. Mocks are data, not
 * executable modules or grants. Bundle and SDK RPC are the production engine. */
export async function testBotTool(files: Record<string, string>, input: z.infer<typeof botToolTestSchema>,
  signal: AbortSignal, authorize: () => void | Promise<void>) {
  const bot = parseBot(files)
  const binding = bot.bindings.find(value => (value.platform === 'discord' ? value.id : conversationBindingKey(value)) === input.binding)
  const entry = bot.entry ? await inspectBotEntry(files, bot.entry, signal) : undefined
  const discovered = entry?.tools.find(value => value.name === input.tool)
  const tool = bot.tools.find(value => value.name === input.tool) ?? discovered
  const toolsetTools = bot.toolsets?.length ? expandToolSets(bot.toolsets) : []
  const customNames = [
    ...bot.tools.map(t => t.name),
    ...(entry?.tools ?? []).filter(d => !bot.tools.some(t => t.name === d.name)).map(t => t.name),
  ]
  const allowedTools = !binding
    ? []
    : binding.tools === undefined
      ? [...new Set([...toolsetTools, ...customNames])]
      : binding.tools.length === 0
        ? []
        : [...new Set([...toolsetTools, ...binding.tools])]
  if (!binding || !tool || !allowedTools.includes(tool.name)) throw new Error('Test tool is not allowed by the selected frozen binding')
  if (Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024) throw new Error('BOT test input exceeds 1 MiB')
  const results = []
  let bytes = 0
  for (const scenario of input.cases) {
    if (!Object.hasOwn(scenario, 'expected')) throw new Error('Each test needs an explicit expected value')
    const calls: Array<{ name: string; input: Record<string, unknown> }> = []
    const mock = async (kind: string, name: string, args: Record<string, unknown>) => {
      signal.throwIfAborted(); await authorize()
      const key = `${kind}:${name}`
      const call = { name: key, input: structuredClone(args) }
      bytes += Buffer.byteLength(JSON.stringify(call))
      if (bytes > 256 * 1024) throw new Error('BOT test call recording exceeds 256 KiB')
      calls.push(call)
      if (!Object.hasOwn(scenario.responses, key)) throw new Error('No explicit mock response')
      return structuredClone(scenario.responses[key])
    }
    const cache = new BotSensitiveCache()
    let actual: unknown, error: string | undefined
    try {
      actual = await executeBotTool({ files, tool: input.tool, args: scenario.args, signal,
        allowedTools, authorize: async () => { await authorize() },
        ...(discovered ? { target: discovered } : {}),
        agentTools: { names: [], call: (name, args) => mock('tool', name, args) },
        sensitive:{projectId:'synthetic',botId:bot.id,revision:input.revision,bindingKey:input.binding,cache,
          resolveSecret:async(secretRef:string) => {const value = await mock('secrets',secretRef,{}); if (typeof value !== 'string') throw new Error('Mock secret must be a string'); return value},
          credentialEpoch:async()=>'synthetic-version',
        },
        fetch: input => mock('fetch', input.url, input),
        channel: async (name, args) => {
          const operation = name === 'discord_attachment_bytes' ? 'discord_attachment_download' : name
          const schemas = binding.platform === 'discord' ? {discord_history:discordHistoryArguments,discord_message_get:discordMessageArguments,discord_attachment_download:discordAttachmentArguments} : binding.platform === 'feishu' ? {feishu_history:feishuHistoryArguments,feishu_message_get:feishuMessageArguments} : {}
          const schema = schemas[operation as keyof typeof schemas]
          if (!schema) throw new Error('Mock channel platform operation mismatch')
          schema.parse(args)
          return mock('channel', name, args)
        },
        host: (name, args) => mock('host', name, args),
        storage: (name, args) => mock('storage', name, args),
        log: async (name, message) => { await mock('log', name, { message }) },
      })
    } catch { error = 'BOT mock execution failed' }
    finally { cache.close() }
    const result = { name: scenario.name, passed: !error && isDeepStrictEqual(actual, scenario.expected), actual, expected: scenario.expected, error, calls }
    results.push(result)
    if (Buffer.byteLength(JSON.stringify(results)) > 512 * 1024) throw new Error('BOT test report exceeds 512 KiB')
  }
  await authorize(); signal.throwIfAborted()
  return { synthetic: true, mode: 'mock', revision: input.revision, binding: input.binding, tool: input.tool,
    module: tool.module, passed: results.every(result => result.passed), results,
    limitation: 'Production restricted BOT SDK engine, mock callbacks only. No credentials, real authentication, HTTP, attachment download, storage writes, messages or deployment. Mock success does not prove live permissions.' }
}
