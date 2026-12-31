import { assertServiceOutput, stampServiceOutput } from '../bots/service-output.ts'
import { channelAddressFromSessionId, channelSessionId } from '../bus/events.ts'
import { ConversationAssignmentUnavailable, type ConversationPolicies } from '../bots/conversation-policy.ts'
import type { DirectoryBots } from '../bots/runtime.ts'
import { conversationBindingKey } from '../bots/contracts.ts'
import type { BotInstanceStore } from './bot-store.ts'
import { ChannelSetupError } from './setup.ts'
import { IntegrationError } from './integration-store.ts'

function unavailableAssignment(error: unknown): boolean {
  return error instanceof ConversationAssignmentUnavailable || error instanceof ChannelSetupError && error.code === 'unknown_bot'
    || error instanceof IntegrationError && ['binding_required', 'bot_disabled', 'observation_disabled'].includes(error.code)
}

/** Enforced on session admission and policy refresh, including non-adapter inputs. */
export function botConversationPolicies(store: BotInstanceStore, existing: ConversationPolicies, directory?: DirectoryBots): ConversationPolicies {
  const retiredAddress = /^(bot|qq|feishu|discord|wechat):/
  const botFor = (id: string) => {
    const address = channelAddressFromSessionId(id)
    if (address) {
      if (id !== channelSessionId(address)) throw new Error('Non-canonical channel session cannot execute')
      if (address.projectId !== store.projectId) throw new Error('Bot Project mismatch')
      store.assertAccess(address.botInstanceId)
      const bot = store.get(address.botInstanceId)
      if (address.platform !== bot.platform) throw new Error('Bot platform mismatch')
      return bot
    }
    if (retiredAddress.test(id)) throw new Error('Unscoped channel session cannot execute')
    return undefined
  }
  const explicitPersonal = (id: string) => {
    const address = channelAddressFromSessionId(id)
    if (!address || !['qq', 'feishu', 'wechat'].includes(address.platform)) return undefined
    const bot = botFor(id)
    return bot?.enabled ? directory?.personalInbox(address) : undefined
  }
  const resolve = (id: string) => {
    const bot = botFor(id)
    if (!bot) return existing.resolve(id)
    if (!bot.enabled) throw new ConversationAssignmentUnavailable('Connection is disabled')
    const assigned = explicitPersonal(id)
    if (assigned) {
      if (!assigned.enabled) throw new ConversationAssignmentUnavailable('Personal inbox assignment is not active')
      return undefined
    }
    if (bot.platform === 'wechat') throw new ConversationAssignmentUnavailable('Explicit Personal WeChat direct inbox assignment required')
    const policy = existing.resolve(id)
    if (!policy?.binding.enabled) throw new ConversationAssignmentUnavailable('Explicit service assignment required')
    return policy
  }
  return {
    createInventoryInferenceReader() {
      const readIntegration = existing.createInventoryInferenceReader?.()
      const connections = new Map<string, { platform: string; enabled: boolean }>()
      let assignments: ReturnType<DirectoryBots['inventoryInference']> | undefined
      return id => {
        if (retiredAddress.test(id)) return null
        try {
          const address = channelAddressFromSessionId(id)
          // Discord observations and delegated contexts can have no inbox address.
          if (!address) return readIntegration ? readIntegration(id) : existing.resolve(id)?.agent
          if (address.projectId !== store.projectId || id !== channelSessionId(address)) return null
          const key = address.botInstanceId
          store.assertAccess(key)
          let connection = connections.get(key)
          if (!connection) {
            const { platform, enabled } = store.get(key)
            connection = { platform, enabled }
            connections.set(key, connection)
          }
          if (!connection.enabled || connection.platform !== address.platform) return null
          if (directory && ['qq', 'feishu', 'wechat'].includes(address.platform)) {
            if (!assignments) {
              // Report a failed scan once, keep this pull unavailable and retry on the next pull.
              try { assignments = directory.inventoryInference() }
              catch (error) { assignments = new Map(); throw error }
            }
            return assignments.get(conversationBindingKey(address)) ?? null
          }
          if (address.platform === 'wechat') return null
          if (address.platform === 'discord' && readIntegration) return readIntegration(id) ?? null
          const service = existing.resolve(id)
          return service?.binding.enabled ? service.agent : null
        } catch (error) {
          if (unavailableAssignment(error) || error instanceof IntegrationError &&
            ['agent_missing', 'agent_definition_unavailable'].includes(error.code)) return null
          throw error
        }
      }
    },
    personal: id => {
      const bot = botFor(id)
      resolve(id) // Live assignment, connection and Project checks.
      const assigned = explicitPersonal(id)
      if (bot && assigned && assigned.bot.agent) {
        const verify = store.accessGuard(bot.id)
        const check = () => {
          verify()
          directory!.assertExecution(assigned.bot.id)
          const live = explicitPersonal(id)
          if (!live?.enabled || live.bot.id !== assigned.bot.id || live.generation !== assigned.generation) throw new Error('Personal BOT execution changed')
        }
        const entry = directory?.discoveredEntry(assigned.revision)
        const declaredAndDiscovered = [
          ...assigned.bot.tools,
          ...(entry?.tools ?? []).filter(discovered => !assigned.bot.tools.some(declared => declared.name === discovered.name)),
        ]
        const allowedNames = declaredAndDiscovered.map(tool => tool.name)
        const customTools = declaredAndDiscovered.map(tool => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters as import('../tools/tool.ts').ToolParameters,
          execute: async (args: Record<string, unknown>, context: import('../tools/context.ts').ExecutionContext) => {
            check()
            const output = await directory!.execute(assigned.bot.id, assigned.revision, allowedNames, tool.name, args, context, undefined, async () => { check() })
            check()
            return JSON.stringify(output)
          },
        }))
        const customToolSets = entry ? [
          ...entry.toolsets,
          ...(entry.instruction ? [{ id: `bot:${assigned.bot.id}`, instruction: entry.instruction, tools: [] }] : []),
        ] : undefined
        return {
          agent: assigned.bot.agent,
          prompt: assigned.bot.prompt,
          botId: assigned.bot.id,
          revision: assigned.revision,
          generation: assigned.generation,
          ...(customTools.length ? { customTools } : {}),
          ...(customToolSets?.length ? { customToolSets } : {}),
          assertCurrent: check,
        }
      }
      return undefined
    },
    managed: id => retiredAddress.test(id) || (botFor(id) ? !explicitPersonal(id)?.enabled : existing.managed(id)),
    resolve,
    inspect(id) {
      try { return resolve(id) }
      catch (error) {
        if (unavailableAssignment(error)) return undefined
        throw error
      }
    },
    authorize: (id, input) => {
      resolve(id)
      if (explicitPersonal(id)?.enabled) {
        existing.assertInputAvailable?.(id)
        if (input.source.kind === 'user') {
          const { sender } = input.source, address = channelAddressFromSessionId(id)!
          if (address.platform === 'wechat' && (sender.isGroup !== false || sender.senderId !== address.conversationId || !sender.channelInputGuard))
            throw new Error('WeChat Personal input requires a verified direct arrival')
          if (sender.channel !== address.platform || sender.chatId !== address.conversationId || sender.channelAddress?.projectId !== address.projectId || sender.channelAddress?.botInstanceId !== address.botInstanceId || sender.channelAddress?.platform !== address.platform || sender.channelAddress?.conversationId !== address.conversationId)
            throw new Error('Personal input source does not match the assigned inbox')
        }
        return
      }
      existing.authorize(id, input)
    },
    tools: (policy, id, state) => {
      resolve(id)
      const tools = existing.tools(policy, id, state), bot = botFor(id)
      if (bot && tools.stampOutput) {
        const verify = store.accessGuard(bot.id), stamp = tools.stampOutput, snapshot = tools.assertSnapshot
        tools.assertSnapshot = () => { verify(); resolve(id); snapshot?.() }
        tools.stampOutput = message => {
          verify(); resolve(id)
          const inner = stamp(message)
          return stampServiceOutput(inner, () => { verify(); resolve(id); assertServiceOutput(inner) })
        }
      }
      return tools
    },
    prompt: (policy, id, state) => { resolve(id); return existing.prompt(policy, id, state) },
    boundary: (policy, id, state) => { resolve(id); return existing.boundary?.(policy, id, state) },
  }
}
