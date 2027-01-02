import { t } from './i18n.ts'
import type { InstallationContextV1 } from './installation-context.ts'
import { parseRuntimeFailure, type RuntimeFailure } from './runtime-recovery.ts'
import type { BootstrapCommandResult, ChildPairInput, ChildSetupInfo, EnsureRuntimeResult as HostRuntimeResult } from '../../desktop/src/bootstrap/contract.ts'
import type { InstallationMode, WizardEvent, WizardState } from '../../desktop/src/wizard/state-machine.ts'
import type { DesktopWindowControls, NativeDirectorySelection } from '../../desktop/src/ipc-contract.ts'
import type { DesktopMicroAppsApi } from '../../desktop/src/micro-app-contract.ts'
import type { DesktopTaskNotificationsApi } from '../../desktop/src/task-notifications-contract.ts'

export type { BootstrapCommandResult, DesktopWindowControls, InstallationMode, NativeDirectorySelection, WizardState }
export type { ChildWizardStep, MainWizardStep } from '../../desktop/src/wizard/state-machine.ts'
export type { DesktopWindowState } from '../../desktop/src/ipc-contract.ts'

// The renderer may request only these two transitions. Main still validates every command.
export type RendererWizardEvent = Extract<WizardEvent, { type: 'select-role' | 'provider-configured' }>

export interface ShadowDesktopApi {
	readonly realtime?: import('../../desktop/src/realtime-contract.ts').DesktopRealtimeApi
	readonly presence?: import('../../desktop/src/presence-contract.ts').DesktopPresenceApi
	readonly fileExplorer?: import('../../desktop/src/file-explorer-contract.ts').DesktopFileExplorerApi
	readonly taskNotifications?: DesktopTaskNotificationsApi
	readonly clipboardFiles?: {
		readFiles(): Promise<Array<{ name: string; bytes: Uint8Array; lastModified: number }>>
	}
	readonly microApps?: DesktopMicroAppsApi
	readonly childLocal?: { status(): Promise<unknown>; inventory(): Promise<unknown> }
	readonly diagnostics?: {
		revealStartupLog(): Promise<void>
	}
	readonly windowControls?: DesktopWindowControls
	readonly folders?: {
		selectDirectory(): Promise<string | null>
	}
	readonly chatContext?: {
		readonly selectFiles: () => Promise<string[]>
		readonly selectFolders: () => Promise<string[]>
		readonly getPathForFile?: (file: File) => string | undefined
	}
	readonly bootstrap: {
		reopenChildPairing?(confirmed: true): Promise<{ restart: boolean }>
		switchRole?(role: 'main' | 'child', executionConsent: boolean): Promise<{ restart: boolean }>
		load(): Promise<WizardState>
		dispatch(event: RendererWizardEvent): Promise<WizardState>
		clear?(): Promise<void>
		commitMainDirectory(selectionId: string): Promise<BootstrapCommandResult>
		initializeMain(): Promise<BootstrapCommandResult>
		prepareProvider?(options: { readonly localExecutor: boolean; readonly port: number }): Promise<EnsureRuntimeResult>
		launchMain(options: { readonly localExecutor: boolean; readonly port: number }): Promise<BootstrapCommandResult>
		ensureRuntime(): Promise<EnsureRuntimeResult>
		retryRuntime?(): Promise<EnsureRuntimeResult>
		childSetup?(): Promise<ChildSetupInfo>
		pairChild?(input: ChildPairInput): Promise<BootstrapCommandResult>
	}
	selectDirectory(): Promise<NativeDirectorySelection | null>
	getMainDirectorySelection?(): Promise<NativeDirectorySelection>
	selectMainDirectoryPath?(path: string): Promise<NativeDirectorySelection>
	readonly copilotLoginHostSupport?: boolean
	openCopilotLogin?(verificationUri: string): Promise<void>
	openExternal?(url: string): Promise<void>
}

// Web and mobile may also supply a client context; the desktop failure shape is common.
export type EnsureRuntimeResult =
	| { readonly ok: true; readonly context: InstallationContextV1 }
	| Extract<HostRuntimeResult, { ok: false }>

export type RendererBootstrapOutcome =
	| { readonly view: 'app'; readonly context: InstallationContextV1 }
	| { readonly view: 'wizard'; readonly initialState: WizardState | null; readonly loadError: boolean }
	| { readonly view: 'runtime-recovery'; readonly role?: InstallationMode; readonly code?: string; readonly failure?: RuntimeFailure }

declare global {
	interface Window {
		readonly shadowDesktop?: ShadowDesktopApi
	}
}

export const MAIN_LAUNCH_PORT = 3124

export async function loadMainDirectorySelection(
	api: ShadowDesktopApi,
	current: NativeDirectorySelection | null,
): Promise<NativeDirectorySelection | null> {
	return current ?? await api.getMainDirectorySelection?.() ?? null
}

export async function commitMainDirectoryChoice(
	api: ShadowDesktopApi,
	path: string,
	current: NativeDirectorySelection | null,
): Promise<BootstrapCommandResult> {
	const selection = api.selectMainDirectoryPath
		? await api.selectMainDirectoryPath(path)
		: current
	if (!selection) throw new Error(t('Choose a Main directory first'))
	return await api.bootstrap.commitMainDirectory(selection.selectionId)
}

export function isBootstrapComplete(state: WizardState): boolean {
	return state.step === 'complete'
}

export function shouldShowFirstRun(state: WizardState): boolean {
	return !isBootstrapComplete(state)
}

export async function loadDesktopBootstrap(api: ShadowDesktopApi): Promise<WizardState> {
	return await api.bootstrap.load()
}

export function browserBootstrap(context: InstallationContextV1): RendererBootstrapOutcome {
	return { view: 'app', context }
}

export async function resolveDesktopBootstrap(api: ShadowDesktopApi): Promise<RendererBootstrapOutcome> {
	let initialState: WizardState
	try {
		initialState = await loadDesktopBootstrap(api)
	} catch {
		return { view: 'wizard', initialState: null, loadError: true }
	}

	if (shouldShowFirstRun(initialState)) {
		return { view: 'wizard', initialState, loadError: false }
	}

	try {
		const runtime = await api.bootstrap.ensureRuntime()
		if (runtime.ok) return { view: 'app', context: runtime.context }
		const failure = parseRuntimeFailure(runtime.failure)
		return {
			view: 'runtime-recovery',
			role: failure?.role ?? initialState.mode ?? undefined,
			code: runtime.code,
			...(failure ? { failure } : {}),
		}
	} catch {
		return { view: 'runtime-recovery', role: initialState.mode ?? undefined }
	}
}