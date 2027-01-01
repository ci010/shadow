import { t, formatNumber } from './i18n.ts'
import { startupFailure as parseRuntimeFailure, type StartupFailure as RuntimeFailure } from '../../desktop/src/bootstrap/contract.ts'

export { parseRuntimeFailure, type RuntimeFailure }
export { STARTUP_FAILURE_KINDS } from '../../desktop/src/bootstrap/contract.ts'

const REASONS: Record<RuntimeFailure['kind'], string> = {
	get 'spawn-error'() { return t('The runtime process could not be launched. Check that Shadow is installed correctly.') },
	get 'configuration-error'() { return t('The runtime configuration or local readiness check was rejected.') },
	get 'port-conflict'() { return t('The runtime port is already in use. Close any other Shadow instance before retrying.') },
	get 'readiness-timeout'() { return t('The runtime did not become ready before the startup deadline.') },
	get 'early-exit'() { return t('The runtime process exited before it was ready.') },
	get 'main-unreachable'() { return t('This Child could not reach Main. Check that Main is running and reachable.') },
	get 'crash'() { return t('The runtime process stopped unexpectedly.') },
}

export function runtimeRecoveryMessage(failure: unknown, code?: string): string {
	const parsed = parseRuntimeFailure(failure)
	if (parsed) return REASONS[parsed.kind]
	if (code === 'profile-missing') return t('The saved launch settings are missing. Reset setup to configure this desktop again.')
	if (code === 'invalid-state') return t('This desktop setup cannot launch a runtime in its current state.')
	return t('The desktop runtime could not be started.')
}

export function runtimeRecoveryDuration(failure: unknown): string | undefined {
	const elapsedMs = parseRuntimeFailure(failure)?.elapsedMs
	if (elapsedMs === undefined) return undefined
	return t('Startup attempt: {value1} s', { value1: formatNumber(elapsedMs / 1_000, { maximumFractionDigits: 1 }) })
}
