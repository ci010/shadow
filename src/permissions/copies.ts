import { createHash } from 'node:crypto'
import { lstat, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { RetainedCopy } from './contract.ts'

const namePattern = /^browser-[a-zA-Z0-9]{6}$/
const marker = '.shadow-released-v1'

/** Never infer inactivity from age or a failed launch. Only the manager
 * that permanently releases this private copy marks it safe. */
export async function markCopyClosed(storage: string, directory: string): Promise<void> {
  try {
    const root = await realpath(storage)
    const container = dirname(directory)
    if (basename(directory) !== 'User Data' || !namePattern.test(basename(container)) ||
        relative(root, dirname(container)) !== '' || relative(container, await realpath(container)) !== '') return
    await writeFile(join(container, marker), '', { flag: 'wx', mode: 0o600 })
  } catch { /* An unmarked copy remains protected; cleanup never affects browser shutdown. */ }
}

export class RetainedCopies {
  constructor(private readonly projects: () => Array<{ id: string; home: string }>) {}

  private async *inventory() {
    for (const { id: projectId, home } of this.projects()) {
      const root = resolve(home, 'browser-profiles')
      // Never traverse a redirected Project or storage root.
      const canonical = await realpath(root).catch(() => undefined)
      if (!canonical || relative(root, canonical) !== '') continue
      for (const item of await readdir(root, { withFileTypes: true })) {
        if (!item.isDirectory() || !namePattern.test(item.name)) continue
        const path = join(root, item.name)
        const stat = await lstat(path).catch(() => undefined)
        if (!stat?.isDirectory() || stat.isSymbolicLink()) continue
        const data = await lstat(join(path, 'User Data')).catch(() => undefined)
        if (!data?.isDirectory() || data.isSymbolicLink()) continue
        const closed = await lstat(join(path, marker)).catch(() => undefined)
        const id = createHash('sha256').update(JSON.stringify([projectId, item.name, stat.dev, stat.ino, stat.birthtimeMs])).digest('hex')
        const copy: RetainedCopy = { id, projectId, label: item.name, createdAt: stat.birthtime.toISOString(), active: !closed?.isFile() }
        yield { copy, path }
      }
    }
  }

  async list(): Promise<RetainedCopy[]> {
    const result: RetainedCopy[] = []
    for await (const { copy } of this.inventory()) result.push(copy)
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async remove(id: string): Promise<boolean> {
    for await (const { copy, path } of this.inventory()) {
      if (copy.id !== id) continue
      if (copy.active || relative(path, await realpath(path)) !== '') return false
      // Unknown files outside the profile are not ours to discard.
      if ((await readdir(path)).some(name => name !== 'User Data' && name !== marker)) return false
      await rm(path, { recursive: true })
      return true
    }
    return false
  }
}
