/** SDK failures may embed user text, URLs and credentials. Report only fixed
 * classifications, never arbitrary names/codes, messages, stacks or objects. */
export type IngressStage = 'stream' | 'admission' | 'dispatch'
const stages = new WeakMap<object, IngressStage>()
export function markIngressFailure(error: unknown, stage: IngressStage): void {
  if (error && typeof error === 'object' && !stages.has(error)) stages.set(error, stage)
}
// Receipt inspection precedes passive CREATE storage and also runs inside the
// UPDATE stream collector. Keep the outer phase, without wrapping the error.
const discordReceipts = new WeakSet<object>()
export function markDiscordReceiptFailure(error: unknown): void {
  if (error && typeof error === 'object') discordReceipts.add(error)
}
const receiptReasons = new Map([
  ['Channel request failed', 'request_failed'],
  ['Invalid Discord JSON response', 'invalid_json'],
  ['Invalid Discord rate limit response', 'invalid_rate_limit'],
  ['Discord channel is disconnected', 'disconnected'],
  ['Discord connection is not a Bot identity.', 'identity'],
  ['Discord returned another conversation.', 'conversation_mismatch'],
  ['Discord receipt DM ancestry is invalid.', 'dm_ancestry'],
  ['Unsupported Discord receipt location; private threads remain closed.', 'unsupported_location'],
  ['Discord receipt ancestry mismatch.', 'ancestry_mismatch'],
  ['Discord returned another server or Bot membership.', 'membership_mismatch'],
  ['Discord returned duplicate role IDs.', 'duplicate_roles'],
  ['Missing Discord role', 'missing_role'],
  ['Invalid Discord permissions', 'permissions'],
  ['Invalid Discord overwrite', 'overwrite'],
  ['Discord request failed: status=401', 'http_401'],
  ['Discord request failed: status=403', 'http_403'],
  ['Discord request failed: status=404', 'http_404'],
  ['Discord request failed: status=429', 'http_429'],
])
function receiptReason(message: string): string {
  if (typeof message === 'string' && /^Discord request failed: status=5[0-9]{2}$/.test(message)) return 'http_5xx'
  return receiptReasons.get(message) ?? 'other'
}
const integrationCodes = new Set(['binding_required', 'channel_access_denied', 'bot_disabled', 'connection_changed',
  'admission_capacity', 'unavailable', 'policy_changed', 'verified_input_required', 'stale_context',
  'observation_disabled', 'observation_permission', 'observation_scope', 'observation_changed', 'observation_capacity'])
const systemCodes = new Set(['EACCES','EPERM','ENOENT','EEXIST','ENOSPC','EIO','ECONNRESET','ETIMEDOUT'])
const admissionReasons = new Map([
  ['No input listener subscription; input not delivered', 'listener_missing'],
  ['No input listener subscription; policy not executed', 'listener_missing'],
  ['Explicit BOT assignment and platform proof required', 'assignment_required'],
  ['Arrival assignment changed; retained in inbox only', 'assignment_changed'],
  ['Selected BOT receive configuration required', 'receive_configuration_required'],
  ['The source bot connection is unavailable', 'connection_unavailable'],
  ['Verified Discord location required', 'location_required'],
  ['Connection changed', 'connection_changed'],
])
const events = new Set(['MESSAGE_CREATE','MESSAGE_UPDATE','MESSAGE_DELETE','MESSAGE_DELETE_BULK',
  'THREAD_CREATE','THREAD_UPDATE','THREAD_DELETE','THREAD_LIST_SYNC','READY','RESUMED',
  'GROUP_MESSAGE_CREATE','GROUP_AT_MESSAGE_CREATE','C2C_MESSAGE_CREATE','AT_MESSAGE_CREATE',
  'DIRECT_MESSAGE_CREATE','GROUP_ADD_ROBOT','CHANNEL_CREATE','CHANNEL_UPDATE','CHANNEL_DELETE'])
export function ingressDispatchEvent(event: unknown): string {
  return typeof event === 'string' && events.has(event) ? event : 'other'
}
export function ingressErrorDetail(error: unknown): string {
  const describe = (value: unknown, depth: number): string => {
    if (!(value instanceof Error)) return 'category=non_error'
    const stage = stages.get(value) ?? 'dispatch'
    let category = 'unknown'
    const code = (value as Error & {code?: unknown}).code
    if (value.name === 'IntegrationError') category = typeof code === 'string' && integrationCodes.has(code) ? `integration:${code}` : 'integration'
    else if (value.name === 'ChannelAdmissionError') category = `admission:${admissionReasons.get(value.message) ?? 'denied'}`
    else if (value.name === 'ChannelConnectionError') category = 'connection'
    else if (value.name === 'AbortError') category = 'aborted'
    else if (value.name === 'ZodError') category = 'schema'
    else if (value.message === 'Watermark journal conflict; reload before retrying') category = 'journal_conflict'
    else if (value.message === 'Channel stream Project mismatch') category = 'stream_project_mismatch'
    if (typeof code === 'string' && systemCodes.has(code)) category = `system:${code}`
    if (discordReceipts.has(value)) category = `discord_receipt:${category === 'unknown' ? receiptReason(value.message) : category}`
    return `phase=${stage} category=${category}${depth < 2 && value.cause !== undefined ? ` cause={${describe(value.cause, depth + 1)}}` : ''}`
  }
  try { return describe(error, 0) } catch { return 'phase=dispatch category=uninspectable' }
}
