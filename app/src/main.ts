import { discoverTeam, loadTeam, memberFetch, teamMode } from './team.ts'
import { defineComponent, h, type Component } from 'vue'
import { createResourceApp as createApp } from './stores/app.ts'
import 'uno.css'
import 'katex/dist/katex.min.css'
import './styles.css'
import App from './App.vue'
import router from './router.ts'
import { createInstallationContextProvider } from './composables/useInstallationContext.ts'
import FirstRunWizard from './FirstRunWizard.vue'
import RuntimeRecovery from './RuntimeRecovery.vue'
import DesktopFrame from './DesktopFrame.vue'
import ChildWorkspace from './ChildWorkspace.vue'
import {
	resolveDesktopBootstrap,
	type RendererBootstrapOutcome,
	type ShadowDesktopApi,
} from './desktop-bootstrap.ts'
import { createTeamClientContext, type InstallationContextV1 } from './installation-context.ts'
import { i18n, initializeI18n, t } from './i18n.ts'

if (teamMode) {
  globalThis.fetch = memberFetch(globalThis.fetch.bind(globalThis), location.origin, () => location.replace('/account'))
  try { await loadTeam() } catch (error) {
    const account = document.createElement('a')
    account.href = '/account'
    account.textContent = '/account'
    document.getElementById('app')?.replaceChildren(account)
    throw error
  }
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
  window.addEventListener('focus', () => { void loadTeam().catch(() => {}) })
}
const stopLocalization = initializeI18n(window)
if (import.meta.hot) import.meta.hot.dispose(stopLocalization)

function desktopRoot(component: Component, props?: Record<string, unknown>) {
	return defineComponent({
		setup: () => () => h(DesktopFrame, null, { default: () => h(component, props) }),
	})
}

function mountMainApp(installationContext: InstallationContextV1): void {
	if (installationContext.mode === 'child') {
		createApp(ChildWorkspace, { apiBase: installationContext.apiBase })
			.use(router)
			.use(i18n)
			.use(createInstallationContextProvider({ ...installationContext, mainWorkspace: true }))
			.mount('#app')
		return
	}
	createApp(App)
		.use(i18n)
		.use(router)
		.use(createInstallationContextProvider(installationContext))
		.mount('#app')
}

function renderDesktopOutcome(api: ShadowDesktopApi, outcome: RendererBootstrapOutcome): void {
	if (outcome.view === 'app') {
		mountMainApp(outcome.context)
		return
	}

	if (outcome.view === 'wizard') {
		const wizard = createApp(desktopRoot(FirstRunWizard, {
			api,
			initialState: outcome.initialState,
			loadError: outcome.loadError,
			onComplete: async () => {
				wizard.unmount()
				await startDesktopApp(api)
			},
			onRetryLoad: async () => {
				wizard.unmount()
				await startDesktopApp(api)
			},
		}))
		wizard.use(i18n).mount('#app')
		return
	}

	const clearSetup = api.bootstrap.clear
	const canReset = typeof clearSetup === 'function' && outcome.role !== 'child'
	const recovery = createApp(desktopRoot(RuntimeRecovery, {
		canReset,
		role: outcome.role,
		code: outcome.code,
		failure: outcome.failure,
		revealLog: api.diagnostics ? () => api.diagnostics!.revealStartupLog() : undefined,
		retry: async () => {
			await api.bootstrap.retryRuntime?.()
			recovery.unmount()
			await startDesktopApp(api)
		},
		reset: canReset
			? async () => {
				await api.bootstrap.clear?.()
				recovery.unmount()
				await startDesktopApp(api)
			}
			: undefined,
	}))
	recovery.use(i18n).mount('#app')
}

async function startDesktopApp(api: ShadowDesktopApi): Promise<void> {
	const outcome = await resolveDesktopBootstrap(api)
	if (outcome.view === 'app' && outcome.context.mode === 'main') {
		try { await discoverTeam(outcome.context.apiBase, 'main') }
		catch {
			const retry = document.createElement('button')
			retry.textContent = t('Retry workspace sign-in')
			retry.onclick = () => location.reload()
			document.getElementById('app')?.replaceChildren(retry)
			return
		}
	}
	renderDesktopOutcome(api, outcome)
}

const desktopApi = window.shadowDesktop
if (teamMode) {
  mountMainApp(createTeamClientContext(location.origin))
} else if (import.meta.env.MODE === 'mobile') {
	const { startMobileClient } = await import('./mobile-bootstrap.ts')
	const dispose = await startMobileClient()
	if (import.meta.hot) import.meta.hot.dispose(dispose)
} else if (desktopApi) {
	await startDesktopApp(desktopApi)
} else {
	// The desktop bundle is not a standalone browser application (including Vite dev).
	const root = document.getElementById('app')
	if (root) root.textContent = 'Open Shadow in the desktop app.'
}
