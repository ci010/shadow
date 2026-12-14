import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { nativeMediaKind } from '../video/native-media.ts'

export const MAX_PRIVATE_MEDIA_BYTES = 128 * 1024 * 1024
export const MEDIA_HEADER_BYTES = 512

// A bounded container check, not a codec or stream guarantee. Decoding and
// model-specific limits remain the native reader's responsibility.
export function hasMediaHeader(name: string, bytes: Uint8Array): boolean {
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const at = (tag: string, offset = 0) => header.toString('latin1', offset, offset + tag.length) === tag
  if (bytes.length < 12) return false
  switch (extname(name).toLowerCase()) {
    case '.wav': return (at('RIFF') || at('RF64')) && at('WAVE', 8)
    case '.avi': return at('RIFF') && at('AVI ', 8)
    case '.aif': case '.aiff': return at('FORM') && (at('AIFF', 8) || at('AIFC', 8))
    case '.mp3': return at('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe6) === 0xe2)
    case '.aac': return at('ID3') || at('ADIF') || (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0)
    case '.flac': return at('fLaC') || at('ID3')
    case '.ogg': case '.oga': case '.opus': return at('OggS')
    case '.amr': return at('#!AMR')
    case '.wmv': case '.wma': return header.readUInt32BE() === 0x3026b275
    case '.webm': case '.weba': case '.mkv': case '.mka': return header.readUInt32BE() === 0x1a45dfa3
    case '.mp4': case '.m4v': case '.mov': case '.m4a': case '.3gp':
      return ['ftyp', 'moov', 'mdat', 'wide', 'free'].some(tag => at(tag, 4))
    case '.flv': return at('FLV')
    case '.mpg': case '.mpeg': return header.readUInt32BE() === 0x1ba || header.readUInt32BE() === 0x1b3
    case '.mts': case '.m2ts': return (bytes[0] === 0x47 && bytes[188] === 0x47) || (bytes[4] === 0x47 && bytes[196] === 0x47)
    default: return false
  }
}

/** Never resolve a Child path against a Main workspace. Only direct, regular
 * files in this session's own uploads directory are eligible. */
export async function resolvePrivateMediaUpload(sessionDataDir: string, path: string): Promise<string | null> {
  if (!nativeMediaKind(path) || /[\0\r\n]/.test(path) || path.split(/[\\/]/).includes('..')) return null
  const uploads = join(sessionDataDir, 'uploads')
  const candidate = resolve(sessionDataDir, path)
  if (dirname(candidate) !== uploads || basename(candidate).startsWith('.') || basename(candidate).includes(':')) return null
  try {
    if (!(await lstat(sessionDataDir)).isDirectory() || !(await lstat(uploads)).isDirectory()) return null
    const info = await lstat(candidate)
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > MAX_PRIVATE_MEDIA_BYTES) return null
    const file = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = await file.stat()
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) return null
      const { buffer, bytesRead } = await file.read({ length: MEDIA_HEADER_BYTES })
      return hasMediaHeader(candidate, buffer.subarray(0, bytesRead)) ? candidate : null
    } finally { await file.close() }
  } catch { return null }
}
