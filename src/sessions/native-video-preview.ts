import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { mediaLimits } from '../providers/native-media.ts'

/** Read-only compatibility for previews created before video results were inline. */
export async function resolveNativeVideoPreview(root: string, path: string): Promise<string | null> {
  if (!/^uploads\/native-video\/[a-f0-9]{64}\.(?:jpeg|png|wav)$/.test(path)) return null
  try {
    for (const part of [dirname(root), root, join(root, 'uploads'), join(root, 'uploads/native-video')]) {
      if (!(await lstat(part)).isDirectory()) return null
    }
    const target = join(root, path)
    const info = await lstat(target)
    return info.isFile() && info.nlink === 1 && info.size && info.size <= mediaLimits.replyBytes ? target : null
  } catch { return null }
}
