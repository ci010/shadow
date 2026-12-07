import type { SerializedLayerFSError } from './errors.ts'

/**
 * NDJSON-RPC wire protocol shared between `LocalNodeTransport` (macOS/Linux),
 * `WslNodeTransport` (Windows local & Remote Child), and `worker-script.ts`.
 */

export type WorkerRequest =
  | {
      id: number
      type: 'call'
      family: string
      method: string
      args: unknown[]
      trackProgress?: boolean
    }
  | {
      id: number
      type: 'cancel_signal'
      targetId: number
    }
  | {
      id: number
      type: 'close'
    }

export type WorkerMessage =
  | {
      type: 'ready'
      pid: number
    }
  | {
      id: number
      type: 'progress'
      data: unknown
    }
  | {
      id: number
      type: 'result'
      data: unknown
    }
  | {
      id: number
      type: 'error'
      error: SerializedLayerFSError
    }
  | {
      type: 'fatal'
      error: SerializedLayerFSError
    }

const BYTES_KEY = '__lfsBytesBase64'
const BIGINT_KEY = '__lfsBigInt'

/**
 * Recursively encodes `Uint8Array`/`Buffer` and `bigint` into JSON-safe
 * envelopes before writing a line to NDJSON stdio.
 */
export function encodeWireValue(value: unknown): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'bigint') {
    return { [BIGINT_KEY]: value.toString() }
  }
  if (value instanceof Uint8Array) {
    return { [BYTES_KEY]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') }
  }
  if (Array.isArray(value)) {
    return value.map(encodeWireValue)
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = encodeWireValue(item)
    }
    return out
  }
  return value
}

/**
 * Recursively decodes `{ __lfsBytesBase64 }` -> `Uint8Array` and
 * `{ __lfsBigInt }` -> `bigint` after `JSON.parse`.
 */
export function decodeWireValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(decodeWireValue)
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1 && keys[0] === BYTES_KEY && typeof record[BYTES_KEY] === 'string') {
    return new Uint8Array(Buffer.from(record[BYTES_KEY], 'base64'))
  }
  if (keys.length === 1 && keys[0] === BIGINT_KEY && typeof record[BIGINT_KEY] === 'string') {
    return BigInt(record[BIGINT_KEY])
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(record)) {
    out[key] = decodeWireValue(item)
  }
  return out
}

export function serializeWorkerLine(payload: WorkerRequest | WorkerMessage): string {
  return `${JSON.stringify(encodeWireValue(payload))}\n`
}

export function parseWorkerLine(line: string): WorkerMessage {
  const trimmed = line.trim()
  if (!trimmed) {
    throw new Error('Empty NDJSON line')
  }
  const parsed = decodeWireValue(JSON.parse(trimmed))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('NDJSON message must be a JSON object')
  }
  const record = parsed as Record<string, unknown>
  if (typeof record.type !== 'string') {
    throw new Error('NDJSON message missing type field')
  }
  return record as WorkerMessage
}

/**
 * Incremental UTF-8 line splitter for chunked stdout streams.
 */
export class NdjsonLineSplitter {
  private buffer = ''

  push(chunk: string | Buffer): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const lines: string[] = []
    let newlineIndex = this.buffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).replace(/\r$/, '')
      this.buffer = this.buffer.slice(newlineIndex + 1)
      if (line.length > 0) lines.push(line)
      newlineIndex = this.buffer.indexOf('\n')
    }
    return lines
  }

  flush(): string[] {
    const remaining = this.buffer.replace(/\r$/, '')
    this.buffer = ''
    return remaining.length > 0 ? [remaining] : []
  }
}
