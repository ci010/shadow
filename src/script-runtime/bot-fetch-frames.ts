import type { ParentPacket } from './protocol.ts'

// Only the private BOT broker has continuation frames. That broker checks
// each token against an admitted request before any transfer takes place.
type Policy = Extract<ParentPacket, {type: 'start'}>['policy']

export function isBotFetchBroker(policy: Policy, module: string): boolean {
  return policy.kind === 'restricted' && policy.imports.includes('@shadow/bot-runtime') && module === 'bot-runtime'
}

export function isBotFetchContinuation(input: unknown): boolean {
  const frame = input as {kind?: unknown; name?: string} | null
  return frame?.kind === 'fetch' && ['upload', 'dispatch', 'metadata', 'pull', 'cancel'].includes(frame.name ?? '')
}
