import { isPreviewBasename, previewLimits } from '../shared/generation-preview.ts'

/** Flat JSON strings only. Keep a bounded preview while counting lines past
 * its end. Ignore unrelated values, never resync on malformed or nested JSON. */
export class WritePreview {
  private state: 'open' | 'member' | 'key' | 'colon' | 'quote' | 'value' | 'separator' | 'stop' = 'open'
  private key = ''
  private escape = ''
  private path = ''
  private basename?: string
  private content?: string
  private truncated = false
  private lines = 0
  private last = ''

  append(chunk: string) {
    for (const char of chunk) {
      if (this.state === 'stop') return
      if (this.state !== 'value' && this.state !== 'key' && /[ \r\n\t]/.test(char)) continue
      switch (this.state) {
        case 'open': this.state = char === '{' ? 'member' : 'stop'; break
        case 'member':
          this.key = ''
          this.state = char === '"' ? 'key' : 'stop'
          break
        case 'key':
          if (char === '"') this.state = 'colon'
          else if (/[a-zA-Z]/.test(char) && this.key.length < 32) this.key += char
          else this.state = 'stop'
          break
        case 'colon': this.state = char === ':' ? 'quote' : 'stop'; break
        case 'quote':
          if (char !== '"' || (this.key === 'content' && this.content !== undefined) ||
            (this.key === 'path' && this.path)) { this.state = 'stop'; break }
          if (this.key === 'content') this.content = ''
          this.state = 'value'
          break
        case 'value': this.value(char); break
        case 'separator': this.state = char === ',' ? 'member' : 'stop'; break
      }
    }
  }

  private value(char: string) {
    if (this.escape) {
      this.escape += char
      if (/^\\u[\da-fA-F]{0,3}$/.test(this.escape)) return
      try { char = JSON.parse(`"${this.escape}"`) }
      catch { this.state = 'stop'; return }
      this.escape = ''
    } else if (char === '\\') {
      this.escape = char
      return
    } else if (char === '"') {
      if (this.key === 'path' && this.path.length <= 4096 && !this.path.includes('://')) {
        const file = this.path.split(/[\\/]/).at(-1)
        if (isPreviewBasename(file)) this.basename = file
      }
      this.state = 'separator'
      return
    } else if (char < ' ') {
      this.state = 'stop'
      return
    }
    if (this.key === 'path' && this.path.length <= 4096) this.path += char
    if (this.key !== 'content') return
    if ((!this.last || this.last === '\n' || this.last === '\r') && !(this.last === '\r' && char === '\n')) this.lines++
    this.last = char
    if (!this.truncated && this.content!.length + char.length <= previewLimits.write) this.content += char
    else this.truncated = true
  }

  snapshot() {
    return {
      ...(this.basename && { basename: this.basename }),
      ...(this.content !== undefined && { preview: this.content.replace(/[\uD800-\uDBFF]$/, ''), lines: this.lines }),
      ...(this.truncated && { previewTruncated: true }),
    }
  }
}
