import { computed, inject } from 'vue'
import { projectBase } from '../api-url.ts'
import { privateCredentialTransport } from '../credential-requests.ts'
import { installationContextKey } from './useInstallationContext.ts'

export function useBotSetupTransport(props: { apiBase: string; projectId: string }) {
  const installation = inject(installationContextKey, null)
  return computed(() => {
    if (privateCredentialTransport(props.apiBase)) return true
    // Desktop pairing already required consent for HTTP on a trusted LAN/VPN.
    // Reuse only that installation's exact Project endpoint, never a URL from chat.
    const context = installation?.value
    if (!context || context.mode === 'client' || !props.projectId || !URL.canParse(context.apiBase)) return false
    if (context.mode === 'child' && !context.mainWorkspace && context.mainConnection !== 'connected') return false
    const host = new URL(context.apiBase)
    return host.protocol === 'http:' && !host.username && !host.password && !host.search && !host.hash
      && projectBase(context.apiBase, props.projectId) === props.apiBase
  })
}
