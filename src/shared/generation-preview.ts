export interface PreviewTool {
  index: number
  name: string
  characters: number
  done: boolean
  /** A bounded prefix of the write tool's top-level content string only. */
  preview?: string
  basename?: string
  lines?: number
  previewTruncated?: boolean
}
export interface GenerationPreview {
  turnId: string
  responseId: string
  attemptId: string
  sequence: number
  startedAt: number
  text: string
  summary: string
  tools: PreviewTool[]
  truncated?: boolean
}
export type GenerationEvent =
  | { event: 'generation'; kind: 'snapshot' | 'delta'; preview: GenerationPreview }
  | { event: 'generation'; kind: 'clear'; responseId: string; attemptId: string; sequence: number; committed?: true }
  | { event: 'generation'; kind: 'reset' }

export const previewLimits = { text: 64 * 1024, summary: 8192, tools: 16, write: 4096, name: 160 }
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const integer = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const string = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max
const id = (v: unknown) => string(v, 1024) && v.length > 0
// Publish only ordinary filenames, never a path fragment, URL, hidden file or key material filename.
export function isPreviewBasename(value: unknown): value is string {
  return string(value, 128) && /^(?:[\p{L}\p{N}_][\p{L}\p{N}_. ()-]*\.[a-zA-Z0-9]{1,16}|Dockerfile|Makefile|README|LICENSE)$/u.test(value) &&
    !/(?:^|[._-])(?:env|credentials?|secrets?|tokens?|passwords?|pem|key|p12|pfx)(?:[._-]|$)/i.test(value)
}
export function isGenerationPreview(v: unknown): v is GenerationPreview {
  return record(v) && id(v.turnId) && id(v.responseId) && id(v.attemptId) && integer(v.sequence) && integer(v.startedAt) &&
    string(v.text, previewLimits.text) && string(v.summary, previewLimits.summary) &&
    (v.truncated === undefined || typeof v.truncated === 'boolean') && Array.isArray(v.tools) && v.tools.length <= previewLimits.tools &&
    v.tools.every(t => record(t) && integer(t.index) && string(t.name, previewLimits.name) && integer(t.characters) && typeof t.done === 'boolean' &&
      (t.basename === undefined || t.name === 'write' && isPreviewBasename(t.basename)) &&
      (t.lines === undefined || t.name === 'write' && integer(t.lines)) &&
      (t.previewTruncated === undefined || t.name === 'write' && typeof t.previewTruncated === 'boolean') &&
      (t.preview === undefined || t.name === 'write' && string(t.preview, previewLimits.write)))
}
export function isGenerationEvent(v: unknown): v is GenerationEvent {
  if (!record(v) || v.event !== 'generation') return false
  if (v.kind === 'reset') return true
  if (v.kind === 'clear') return id(v.responseId) && id(v.attemptId) && integer(v.sequence) &&
    (v.committed === undefined || v.committed === true)
  return (v.kind === 'delta' || v.kind === 'snapshot') && isGenerationPreview(v.preview)
}
