import type { IoSource } from '../../../src/io/contracts.ts'
import { t } from '../i18n.ts'

let restricted = false
export const MOBILE_CAPTURE_UNAVAILABLE = 'Camera, microphone, and screen capture are not supported by this mobile client. Use the browser or desktop app, or upload an existing file.'

/** User-initiated composer attachments do not grant agent-requested I/O capabilities. */
export function installMobileCaptureRestriction() {
  const previous = restricted
  restricted = true
  return () => { restricted = previous }
}
export function mobileCaptureRestricted(): boolean { return restricted }
export function mobileCaptureIssue(sources: readonly Pick<IoSource, 'kind'>[]): string | undefined {
  return restricted && sources.some(source => source.kind === 'microphone' || source.kind === 'camera' || source.kind === 'screen')
    ? t(MOBILE_CAPTURE_UNAVAILABLE) : undefined
}
