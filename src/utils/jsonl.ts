import { createReadStream } from 'node:fs'
import { isNotFoundError } from './runtime.ts'

interface JsonlLineOptions {
  skipEmpty?: boolean
  /** Absolute byte offset previously reported at a line boundary. */
  after?: number
  /** Physical line boundary before parsing; undefined for an unterminated tail. */
  onLineEnd?: (end: number | undefined) => void
}

export interface JsonlReadOptions extends JsonlLineOptions {
  onParseError?: (line: string, error: unknown) => void
}

/**
 * Stream a JSONL file line-by-line without loading the whole file into memory.
 */
export async function* streamJsonlLines(
  filePath: string,
  options: JsonlLineOptions = {},
): AsyncGenerator<string> {
  const { skipEmpty = true, after = 0, onLineEnd } = options
  if (!Number.isSafeInteger(after) || after < 0) throw new RangeError('Invalid JSONL byte offset')

  // Probe the file with a stream so we can mirror the original error semantics
  // (silently return on ENOENT, otherwise rethrow). `createReadStream` is lazy
  // so we await the `open` event before iterating.
  const stream = createReadStream(filePath, { start: after })
  try {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        stream.off('error', onError)
        resolve()
      }
      const onError = (err: unknown) => {
        stream.off('open', onOpen)
        reject(err)
      }
      stream.once('open', onOpen)
      stream.once('error', onError)
    })
  } catch (err) {
    if (isNotFoundError(err)) return
    throw err
  }

  try {
    // Split bytes before decoding: UTF-8 may straddle chunks, and re-encoding
    // replacement characters from malformed input would skew all later offsets.
    let offset = after
    const fragments: Buffer[] = []
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0
      let lf: number
      while ((lf = chunk.indexOf(10, start)) >= 0) {
        let raw: string
        if (fragments.length) {
          fragments.push(chunk.subarray(start, lf))
          raw = Buffer.concat(fragments).toString('utf8')
          fragments.length = 0
        } else {
          raw = chunk.toString('utf8', start, lf)
        }
        start = lf + 1
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (skipEmpty && !line.trim()) continue
        onLineEnd?.(Number.isSafeInteger(offset + start) ? offset + start : undefined)
        yield line
      }
      if (start < chunk.length) fragments.push(chunk.subarray(start))
      offset += chunk.length
    }

    if (fragments.length) {
      const raw = Buffer.concat(fragments).toString('utf8')
      const tail = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (tail.length && (!skipEmpty || tail.trim())) {
        onLineEnd?.(undefined)
        yield tail
      }
    }
  } finally {
    stream.destroy()
  }
}

/**
 * Stream parsed JSON objects from a JSONL file.
 */
export async function* streamJsonlObjects<T = Record<string, unknown>>(
  filePath: string,
  options: JsonlReadOptions = {},
): AsyncGenerator<T> {
  for await (const line of streamJsonlLines(filePath, options)) {
    let parsed: T
    try {
      parsed = JSON.parse(line) as T
    } catch (error) {
      options.onParseError?.(line, error)
      continue
    }
    yield parsed
  }
}
