import { defineTool, type BotToolContext } from '@shadow/bot-sdk'

// Example SDK code, NOT a host provider. Replace identifiers/scopes, never paste private keys here.
const policy = {
  origin: 'https://api.github.com', appId: '12345', installationId: '67890',
  repositories: ['example-repo'], permissions: { issues: 'read' }, credentialRef: 'github-app-key',
}
const cacheKey = JSON.stringify(policy)
const ttlMs = 45 * 60_000

export async function installationToken(ctx: BotToolContext): Promise<string> {
  const cached = await ctx.sensitiveCache.getOrCreate(cacheKey, { ttlMs, refreshBeforeMs: 60_000 }, async () => {
    const privateKey = await ctx.secrets.get(policy.credentialRef)
    const now = Math.floor(Date.now() / 1000)
    const unsigned = [
      await ctx.crypto.base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
      await ctx.crypto.base64url(JSON.stringify({ iss: policy.appId, iat: now - 60, exp: now + 540 })),
    ].join('.')
    const jwt = unsigned + '.' + await ctx.crypto.sign({ algorithm: 'RS256', privateKey, data: unsigned })
    const response = await ctx.services.call('exchange', {
      method: 'POST', path: `/app/installations/${policy.installationId}/access_tokens`,
      headers: { authorization: `Bearer ${jwt}` },
      body: { repositories: policy.repositories, permissions: policy.permissions },
      // No idempotencyKey: explicitly approved read-acquisition grant, no durable token receipt.
    }) as { body: { token: string; expires_at: string } }
    const { token, expires_at } = response.body
    const expiresAt = Date.parse(expires_at)
    if (typeof token !== 'string' || !token || !Number.isFinite(expiresAt) || expiresAt <= Date.now() + ttlMs || expiresAt > Date.now() + 65 * 60_000)
      throw new Error('Invalid installation credential lifetime')
    return { token, expiresAt }
  })
  if (cached.expiresAt <= Date.now()) {
    await ctx.sensitiveCache.invalidate(cacheKey)
    throw new Error('Installation credential expired')
  }
  return cached.token
}

export default defineTool({
  async execute(_args, ctx) {
    const token = await installationToken(ctx)
    try {
      return await ctx.services.call('issues', { method: 'GET', path: '/repos/example-owner/example-repo/issues', headers: { authorization: `Bearer ${token}` } })
    } catch (error) {
      // Invalidate only. Never automatically replay writes or uncertain operations.
      if ((error as { status?: number }).status === 401) await ctx.sensitiveCache.invalidate(cacheKey)
      throw error
    }
  },
})
