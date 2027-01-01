// Normalized service input through real deployment checks and the selected handler.
// Synthetic local BOT packages only: no adapters, provider, Session or network.
import { join } from 'node:path'
import { BotDeployments } from '../src/bots/deployments.ts'
import { DirectoryBots } from '../src/bots/runtime.ts'
import { BotInstanceStore } from '../src/channels/bot-store.ts'
import { channelInputFixture } from '../src/testing/channel-input.ts'
import { withTempWorkspace } from '../src/testing/workspace.ts'

export async function benchmarkBotRouting(size: number, warmup: number, iterations: number) {
  const bindingsPerBot = 100
  const samples: number[] = []
  let reads = 0
  class CountingDeployments extends BotDeployments {
    override read(id: string) { reads++; return super.read(id) }
  }
  await withTempWorkspace(async workspace => {
    const projectId = 'routing-benchmark'
    const bots = new BotInstanceStore({ projectId, path: join(workspace, 'connections.json') })
    const connection = bots.create('qq', 'fixture', { enabled: true, appId: 'fixture', secret: 'fixture' })
    const deployments = new CountingDeployments({ projectId, directory: join(workspace, 'deployments'),
      runGit: async () => { throw new Error('Use bounded deployment storage') } })
    for (let index = 1; index <= size; index++) {
      const id = `support-${index}`
      const bindings = Array.from({ length: bindingsPerBot }, (_, n) => ({ platform: 'qq', botInstanceId: connection.id,
        conversationId: `group:${index}-${n}`, tools: [] }))
      const frozen = deployments.freeze({ 'BOT.md': `---\nid: ${id}\nmode: service\n---\nFixture`, 'bot.json': JSON.stringify({ bindings }) })
      await deployments.deploy({ id, source: { folderId: 'fixture', directory: id }, ...frozen })
    }
    const directory = new DirectoryBots(deployments)
    try {
      const inputs = channelInputFixture({ projectId, bots, directory, receive: async message => ({
        status: 'accepted', sessionId: message.chatId, inputId: message.messageId,
      }) })
      const chatId = `group:${size}-${bindingsPerBot - 1}`
      const message = { channel: 'qq', chatId, channelAddress: { projectId, botInstanceId: connection.id, platform: 'qq' as const,
        conversationId: chatId }, senderId: 'fixture', isGroup: true, admin: false, messageId: 'input', content: 'hello', timestamp: new Date().toISOString() }
      for (let i = -warmup; i < iterations; i++) {
        if (i === 0) reads = 0
        const start = performance.now()
        const receipt = await inputs.receive(message)
        const elapsed = performance.now() - start
        if (receipt.sessionId !== chatId || receipt.inputId !== message.messageId) throw new Error('Unexpected BOT delivery')
        if (i >= 0) samples.push(elapsed)
      }
    } finally { directory.disposeSensitiveCache() }
  })
  samples.sort((a, b) => a - b)
  return { size, bindingsPerBot, readsPerRoute: reads / iterations,
    medianMs: (samples[Math.floor((iterations - 1) / 2)] + samples[Math.floor(iterations / 2)]) / 2,
    p95Ms: samples[Math.ceil(iterations * 0.95) - 1] }
}

if (import.meta.main) {
  const warmup = 15, iterations = 100, results = []
  for (const size of [1, 5, 10]) results.push(await benchmarkBotRouting(size, warmup, iterations))
  console.log(JSON.stringify({ node: process.version, warmup, iterations, results }, null, 2))
}
