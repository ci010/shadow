/** Public categories only. Transport errors and response bodies stay with the host. */
export const providerFailureKinds = ['authentication', 'credentials-missing', 'credentials-expired', 'authorization', 'network', 'proxy', 'rate-limit', 'unavailable', 'storage', 'request'] as const
export type ProviderFailureKind = typeof providerFailureKinds[number]
