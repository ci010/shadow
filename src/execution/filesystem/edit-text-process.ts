/** Fixed one-shot filesystem helper. Nothing from the workspace is executed. */
import { runTextEdit } from './edit-text-core.ts'
import { TextEditError, type TextEditInput } from './edit-text-errors.ts'

if (process.send) {
  const controller = new AbortController()
  process.once('disconnect', () => controller.abort())
  let started = false
  process.on('message', async (input: TextEditInput | 'cancel') => {
    if (input === 'cancel') { controller.abort(); return }
    if (started) return
    started = true
    const packet = await runTextEdit(input, controller.signal).then(result => ({ result }), error =>
      error instanceof TextEditError ? { status: error.status, message: error.message } : { code: error?.code })
    if (process.connected) process.send!(packet, () => process.disconnect())
  })
}
