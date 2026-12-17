import { apiUrl } from './api-url.ts'
import type { AutomationPeriod } from '../../src/cron/profile-contract.ts'

/** Profile reads retain the owning Project prefix, including bases ending in '/'. */
export function automationProfileUrl(base: string, featureId: string, period: AutomationPeriod = '24h'): URL {
  return apiUrl(base, `/api/automations/${encodeURIComponent(featureId)}/profile`, period === '24h' ? undefined : { period })
}

export function sessionProfileUrl(base: string, sessionId: string): URL {
  return apiUrl(base, `/api/sessions/${encodeURIComponent(sessionId)}/profile`)
}
