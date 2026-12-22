import { COPILOT_CHUNK, copilotArgs, executeCopilotRead, readPage, scanPage } from '../execution/copilot-read.ts'
import { DEVICE_HOME_WORKDIR } from '../execution/device-home.ts'
import { COPILOT_IMPORT_OPERATION, isExecutionIdentifier } from '../execution/workdir-contracts.ts'
import type { ProjectExecutor } from '../projects/executor.ts'

export { COPILOT_IMPORT_OPERATION }

type Key = { key: string; log: boolean; workspace: boolean; partial?: boolean; turns?: number }
export interface ImportDeviceSource {
  scan(nodeId: string, path: string, signal: AbortSignal): Promise<{ keys: Key[]; indexPresent: boolean; indexWarning?: boolean }>
  read(nodeId: string, path: string, key: string, name: 'events.jsonl' | 'workspace.yaml' | 'index.turns', signal: AbortSignal): Promise<ReadableStream<Uint8Array>>
}

interface DeviceOptions {
  mainNodeId: () => string
  home: string
  executor: ProjectExecutor
  available: (nodeId: string) => boolean
}

export function createImportDeviceSource(options: DeviceOptions): ImportDeviceSource {
  // Pin the route for the entire scan/stream. Re-check liveness on every RPC.
  function bind(nodeId: string) {
    if (!isExecutionIdentifier(nodeId)) throw new Error('Invalid import device')
    const local = nodeId === options.mainNodeId()
    return async (input: unknown, signal: AbortSignal): Promise<unknown> => {
      signal.throwIfAborted()
      const args = copilotArgs.parse(input)
      if (local) return executeCopilotRead(options.home, args, signal)
      if (!options.available(nodeId)) throw new Error('Copilot import unavailable on this Child')
      const id = crypto.randomUUID()
      const now = Date.now()
      const controller = new AbortController()
      let output = '', completed = false
      try {
        for await (const event of options.executor.execute({
          version: 2, jobId: id, idempotencyKey: id, sessionId: 'copilot-import', turnId: id,
          nodeId, workdirId: DEVICE_HOME_WORKDIR, operation: COPILOT_IMPORT_OPERATION, args,
          createdAt: new Date(now).toISOString(), deadlineAt: new Date(now + 30_000).toISOString(),
        }, AbortSignal.any([controller.signal, signal]))) {
          if (event.type === 'stdout') output += event.chunk
          if (completed || output.length > 384 * 1024 || event.type === 'stderr') {
            controller.abort()
            throw new Error('Invalid Child import response')
          }
          if ('receipt' in event) {
            if (event.receipt.state !== 'completed') throw new Error('Child import operation failed')
            completed = true
          }
        }
        signal.throwIfAborted()
        if (!completed) throw new Error('Incomplete Child import response')
        return JSON.parse(output)
      } finally { controller.abort() }
    }
  }

  return {
    async scan(nodeId, path, signal) {
      const execute = bind(nodeId)
      const keys: Key[] = []
      let after: string | undefined
      let indexPresent = false, indexWarning = false
      for (;;) {
        const page = scanPage.parse(await execute({ action: 'scan', path, after }, signal))
        signal.throwIfAborted()
        let previous = after
        for (const item of page.keys) {
          if (previous && item.key <= previous) throw new Error('Invalid Copilot listing order')
          keys.push(item)
          previous = item.key
        }
        indexPresent ||= page.indexPresent
        // Legacy Children only reported the existence of session-store.db.
        indexWarning ||= page.indexWarning ?? page.indexPresent
        if (!page.next) return { keys, indexPresent, ...(indexWarning && { indexWarning }) }
        if (!page.keys.length || page.next !== previous) throw new Error('Invalid Copilot listing cursor')
        after = page.next
      }
    },
    async read(nodeId, path, key, name, signal) {
      const execute = bind(nodeId)
      const cancel = new AbortController()
      const active = AbortSignal.any([signal, cancel.signal])
      let offset = 0, version: string | undefined, size: number | undefined
      async function next() {
        const page = readPage.parse(await execute({ action: 'read', path, key, name, offset }, active))
        active.throwIfAborted()
        version ??= page.version
        size ??= page.size
        const bytes = Buffer.from(page.data, 'base64')
        if (version !== page.version || size !== page.size || page.offset !== offset || bytes.toString('base64') !== page.data
          || bytes.length !== Math.min(COPILOT_CHUNK, size - offset)) throw new Error('Invalid or changed Copilot source')
        offset += bytes.length
        return bytes
      }
      let first: Buffer | undefined = await next()
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          active.throwIfAborted()
          const bytes = first ?? await next()
          first = undefined
          if (bytes.length) controller.enqueue(bytes)
          if (offset === size) controller.close()
        },
        cancel() { cancel.abort() },
      }, { highWaterMark: 0 })
    },
  }
}
