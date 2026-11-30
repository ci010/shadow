import { fork } from 'node:child_process'
import { constants } from 'node:fs'
import { TextEditError, editConflict, type TextEditInput } from './edit-text-errors.ts'

export { TextEditError } from './edit-text-errors.ts'
export const safeTextEditingSupported = ['darwin', 'linux'].includes(process.platform)
  && !!constants.O_NOFOLLOW && !!constants.O_DIRECTORY

interface EditResult { version: string; content?: string }
interface Packet { result?: EditResult; status?: TextEditError['status']; message?: string; code?: string }

function run(input: TextEditInput, signal: AbortSignal): Promise<EditResult> {
  signal.throwIfAborted()
  if (!safeTextEditingSupported) throw new TextEditError(501, 'Safe source editing is unavailable on this host platform.')
  return new Promise((resolve, reject) => {
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
    const child = fork(new URL(`./edit-text-process.${extension}`, import.meta.url), [], {
      cwd: '/', execArgv: [], env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json',
    })
    let packet: Packet | undefined
    let failure: Error | undefined
    const send = (message: TextEditInput | 'cancel') => {
      if (child.connected) child.send(message, error => { if (error && child.connected) { failure = error; child.disconnect() } })
    }
    const cancel = () => send('cancel') // Let the helper clean up through its pinned cwd.
    const timer = setTimeout(() => { failure = new Error('Source edit helper timed out.'); cancel() }, 25_000)
    const hardTimeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', error => { failure = error })
    child.once('message', (message: Packet) => { packet = message })
    child.once('close', code => {
      clearTimeout(timer)
      clearTimeout(hardTimeout)
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) reject(signal.reason)
      else if (!failure && code === 0 && packet?.result) resolve(packet.result)
      else if (packet?.status && packet.message) reject(new TextEditError(packet.status, packet.message))
      else reject(failure ?? Object.assign(new Error('Source edit helper failed.'), { code: packet?.code }))
    })
    if (signal.aborted) child.disconnect()
    else send(input)
  })
}

export async function readEditableText(base: string, path: string, signal: AbortSignal) {
  const { content, version } = await run({ base, path }, signal)
  if (typeof content !== 'string') throw new Error('Source edit helper did not return a snapshot.')
  return { content, version }
}

// The version includes file identity. Concurrent saves of one version are
// serialized even when the file is opened through different Project routes.
const saving = new Set<string>()
export async function saveEditableText(base: string, path: string, content: string, version: string, signal: AbortSignal) {
  if (saving.has(version)) throw editConflict()
  saving.add(version)
  try { return await run({ base, path, edit: { content, version } }, signal) }
  finally { saving.delete(version) }
}
