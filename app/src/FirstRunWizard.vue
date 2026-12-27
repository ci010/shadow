<template>
	<main class="setup-shell">
		<div v-if="joining" class="brand"><img :src="shadowLogo" alt="">Shadow</div>
		<section class="setup-panel" :class="{ joining }" aria-labelledby="setup-title">
			<ol v-if="joining" class="steps" :aria-label="progressLabel">
				<li v-for="(label, index) in selectedRole === 'main' ? [t('Device role'), t('Provider setup'), t('You are ready')] : [t('Device role'), t('Device name'), t('Confirm access')]" :key="index" :aria-current="index === childStep ? 'step' : undefined">
					<svg v-if="index < childStep" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8l4 4L14 4"/></svg>
					<span v-else>0{{ index + 1 }}</span>{{ label }}
				</li>
			</ol>
			<template v-else>
				<header class="setup-header">
					<img class="brand-mark" :src="shadowLogo" alt="" draggable="false">
					<h1 id="setup-title">{{ heading }}</h1>
					<span v-if="state" class="step-count">{{ progressLabel }}</span>
				</header>
				<div v-if="state" class="progress-track" aria-hidden="true">
					<span :style="{ width: `${progressPercent}%` }" />
				</div>
			</template>

			<div v-if="loadError" class="notice error-notice" role="alert">
				<strong>{{ t('Setup could not be loaded.') }}</strong>
				<span>{{ t('Check the desktop connection, then try again.') }}</span>
				<button class="secondary-button" :disabled="busy" @click="emit('retry-load')">{{ t('Retry') }}</button>
			</div>

			<template v-else-if="state">
				<DesktopRoleSettings v-if="state.mode === 'main'" />
				<div v-if="state.mode === 'child' && state.step === 'complete'" class="setup-content" role="status">
					<h1 id="setup-title">{{ t('Connecting to Main — approval may still be pending') }}</h1>
					<template v-if="childFingerprint && !childSetupBlocked">
						<p class="lead">{{ t('Compare this fingerprint with the pending device on Main. Approve only if they match. Local setup completion does not mean approval.') }}</p>
						<strong>{{ t('Device fingerprint') }}</strong>
						<code class="pairing-fingerprint">{{ childFingerprint }}</code>
					</template>
					<div class="actions">
						<button v-if="!childFingerprint || childSetupBlocked" type="button" class="secondary-button" :disabled="busy" @click="retryChildInfo">{{ t('Retry') }}</button>
						<button class="primary-button" type="button" :disabled="busy" @click="emit('complete')">{{ t('Continue') }}</button>
					</div>
				</div>
				<form v-else-if="joining" class="setup-content child-form" @submit.prevent="advance">
					<template v-if="childStep === 0">
						<h1 id="setup-title">{{ heading }}</h1>
						<template v-if="state.mode === null">
							<p class="lead">{{ t('Choose where to host your projects and sessions.') }}</p>
							<div class="role-list" role="radiogroup" :aria-label="t('Computer role')">
								<label class="role-option" :class="{ selected: selectedRole === 'child' }">
									<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="1"/><path d="M4 16l-2 4h20l-2-4"/></svg>
									<span><strong>{{ t('Join an existing Main') }} <small>Child</small></strong><small>{{ t('Use an invitation to connect this computer to another Main.') }}</small></span>
									<input v-model="selectedRole" name="role" type="radio" value="child" :disabled="busy">
								</label>
								<label class="role-option" :class="{ selected: selectedRole === 'main' }">
									<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="7" rx="1"/><rect x="2" y="14" width="20" height="7" rx="1"/><path d="M6 6h1M6 17h1"/></svg>
									<span><strong>{{ t('Set up Main on this computer') }}</strong><small>{{ t('Host projects and sessions here and let other devices join.') }}</small></span>
									<input v-model="selectedRole" name="role" type="radio" value="main" :disabled="busy">
								</label>
							</div>
						</template>
						<template v-if="selectedRole === 'main'">
							<details v-if="!resumeMain" class="advanced-setup">
								<summary>{{ t('Advanced settings (optional)') }}</summary>
								<label class="toggle-row role-capability">
									<span><strong>{{ t('Also run tasks on this computer') }}</strong><small id="local-executor-help">{{ t('When off, execution tasks require a connected Child device. Main still manages your sessions and data.') }}</small></span>
									<input v-model="localExecutor" type="checkbox" role="switch" :disabled="busy" :aria-label="t('Also run tasks on this computer')" aria-describedby="local-executor-help">
								</label>
								<label class="toggle-row">
									<span><strong>{{ t('Choose a different data folder') }}</strong><small>{{ t('Optional. Otherwise, Shadow uses the saved or default location.') }}</small></span>
									<input v-model="customDirectory" type="checkbox" :disabled="busy" :aria-label="t('Choose a different data folder')">
								</label>
							</details>
						</template>
						<template v-else-if="!manualPairing">
							<label class="field-label" for="child-invitation">{{ t('Main invitation') }}</label>
							<p v-if="savedEndpoint" class="field-help">{{ isIrohEndpoint(savedEndpoint) ? t('This device can only use a new encrypted invitation from the same Main to reconnect. You cannot switch Main or use HTTP.') : t('For a saved HTTP or HTTPS connection, pair again using the same Main address and protocol. If the device is still approved, ask Main to revoke it in Device management first, then approve the new request.') }}</p>
							<input id="child-invitation" v-model="invitationText" type="password" class="directory-input" :placeholder="t('Paste the complete invitation')" required :disabled="busy" autocomplete="off" spellcheck="false" aria-describedby="child-invitation-help" :aria-invalid="!!targetError">
							<p id="child-invitation-help" class="field-help" :role="targetError ? 'alert' : undefined">{{ targetError || (invitationPreview.endpoint ? t('Main: {endpoint}', { endpoint: invitationPreview.endpoint }) : t('One paste includes Main’s address and pairing details. Keep the invitation private.')) }}</p>
						</template>
						<template v-else>
							<label class="field-label" for="child-endpoint">{{ t('Main device endpoint') }}</label>
							<input id="child-endpoint" v-model="child.endpoint" class="directory-input" type="url" placeholder="http://192.168.1.10:3124" required :disabled="busy" autocomplete="off">
							<p v-if="targetError" role="alert" class="field-help">{{ targetError }}</p>
							<div class="child-fields">
								<div><label class="field-label" for="child-offer">{{ t('Offer ID') }}</label><input id="child-offer" v-model="child.offerId" class="directory-input" required :disabled="busy" autocomplete="off"></div>
								<div><label class="field-label" for="child-pin">{{ t('Six-digit PIN') }}</label><input id="child-pin" v-model="child.pin" class="directory-input" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required :disabled="busy" autocomplete="off"></div>
							</div>
						</template>
						<button v-if="selectedRole === 'child' && !isIrohEndpoint(savedEndpoint)" type="button" class="link" :disabled="busy" @click="togglePairingMode">{{ manualPairing ? t('Paste invitation instead') : t('Use legacy pairing details') }}</button>
					</template>
					<template v-else-if="childStep === 1">
						<div class="destination"><span>{{ endpoint }} · Child</span><button type="button" class="link" :disabled="busy" @click="backToInvitation">{{ t('Change invitation') }}</button></div>
						<h1 id="setup-title">{{ t('This computer') }}</h1>
						<label class="field-label" for="child-name">{{ t('Device name') }}</label>
						<input id="child-name" v-model="child.displayName" class="directory-input" required maxlength="128" :disabled="busy">
					</template>
					<template v-else>
						<h1 id="setup-title">{{ t('Confirm device access') }}</h1>
						<p class="lead">{{ savedEndpoint && encrypted ? t('If this device is still approved, it can reconnect without another approval. Otherwise, Main must approve the request.') : t('The Main maintainer must review and approve this computer after you submit.') }}</p>
						<dl class="summary">
							<div><dt>{{ t('Connect to') }}</dt><dd>{{ endpoint }}</dd><dd>Main</dd></div>
							<div v-if="'relayUrl' in invitationPreview && invitationPreview.relayUrl"><dt>{{ t('Relay URL') }}</dt><dd>{{ invitationPreview.relayUrl }}</dd></div>
							<div><dt>{{ t('This computer') }}</dt><dd>{{ child.displayName.trim() }}</dd><dd>Child</dd></div>
						</dl>
						<label v-if="!encrypted && !endpoint.startsWith('https:')" class="consent-row"><input v-model="child.allowInsecureLocalTransport" type="checkbox" :disabled="busy"><span>{{ t('Use HTTP on a trusted LAN/VPN for testing only. Traffic and the PIN are not encrypted. Never use this on the public internet; device authentication remains required.') }}</span></label>
						<p v-if="transportError" class="notice error-notice" role="alert">{{ t(transportError) }}</p>
						<label class="field-label" for="child-home">{{ t('Child data folder') }}</label>
						<div class="directory-field"><input id="child-home" v-model="child.dataDir" class="directory-input" required :disabled="busy || childSaved"><button type="button" class="secondary-button" :disabled="busy || childSaved" @click="pickChildFolder('dataDir')">{{ t('Browse…') }}</button></div>
						<label class="field-label" for="child-workdir">{{ t('Shared work folder') }}</label>
						<div class="directory-field"><input id="child-workdir" v-model="child.workdir" class="directory-input" required :disabled="busy || state.step === 're-pair-child'"><button type="button" class="secondary-button" :disabled="busy || state.step === 're-pair-child'" @click="pickChildFolder('workdir')">{{ t('Browse…') }}</button></div>
						<details class="field-help"><summary>{{ t('Folder requirements') }}</summary>{{ t('Use separate folders, not a drive root. Child home stays fixed after the first attempt so retries retain this device\'s identity. No existing data is moved or deleted.') }}</details>
						<label class="consent-row"><input v-model="executionConsent" type="checkbox" :disabled="busy" required><span>{{ t('I allow the approved Main to read/write the work folder, create managed workdirs under Child home, and execute commands as my OS account.') }} <strong>{{ t('Shell access is not a sandbox and can access other host files.') }}</strong> {{ t('Pair only with a Main you trust with this access.') }}</span></label>
						<p v-if="encrypted" class="field-help">{{ t('After approval, this Child can use Main’s projects, sessions and settings over an encrypted connection without another login.') }}</p>
						<p v-else class="field-help">{{ t('After approval, this Child can operate Main’s projects, sessions and application settings without another login. Workspace traffic uses the same device transport; trusted-network HTTP is not encrypted.') }}</p>
					</template>
					<div v-if="childFingerprint" class="notice" role="status">
						<strong>{{ t('This device\'s fingerprint') }}</strong><code class="pairing-fingerprint">{{ childFingerprint }}</code>
						<span>{{ t('If Main already shows this pending device, compare this fingerprint, approve it there, then retry here. Retrying keeps the same identity even if the first response was lost.') }}</span>
					</div>
					<div class="actions">
						<button v-if="state.mode === 'child' && childSetupBlocked" type="button" class="secondary-button" :disabled="busy" @click="retryChildInfo">{{ t('Retry') }}</button>
						<button v-if="childStep" class="secondary-button" type="button" :disabled="busy" @click="goBack">{{ t('Back') }}</button>
						<button class="primary-button" type="submit" :disabled="!canAdvance">
							{{ busy ? (childStep === 2 ? t('Submitting pairing request…') : t('Preparing your workspace…')) : childStep === 2 ? t('Submit access request') : t('Continue') }}
							<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h12M8 2l6 6-6 6"/></svg>
						</button>
					</div>
				</form>

				<div v-else-if="state.step === 'choose-data-directory' && !automaticDirectory" class="setup-content">
					<p class="lead">{{ t('Choose where Shadow stores its settings and workspace data, or keep the recommended location.') }}</p>
					<label class="field-label" for="main-directory">{{ t('Data folder') }}</label>
					<div class="directory-field">
						<input
							id="main-directory"
							v-model="directoryPath"
							class="directory-input"
							type="text"
							:disabled="busy"
							:readonly="!api.selectMainDirectoryPath"
							:placeholder="t('Enter a full directory path')"
							aria-describedby="main-directory-help"
							autocomplete="off"
							spellcheck="false"
							@keydown.enter="commitDirectory"
						>
						<button class="secondary-button" :disabled="busy" @click="pickDirectory">{{ t('Browse…') }}</button>
					</div>
					<p id="main-directory-help" class="field-help">{{ t('Accept this location, edit the full path, or browse for another folder. Shadow creates the folder when you save. Existing data is not moved or deleted.') }}</p>
					<div class="actions">
						<button class="primary-button" :disabled="busy || (!directoryPath.trim() && !directorySelection)" @click="commitDirectory">
							{{ busy ? t('Saving…') : t('Use this directory') }}
						</button>
					</div>
				</div>

				<div v-else-if="state.mode === 'main'" class="setup-content">
					<template v-if="providerContext && providerStatus && !providerStatus.ready">
						<ProviderSetup :api-base="providerContext.apiBase" :status="providerFormStatus" mode="setup"
							@configured="providerConfigured" @retry="prepareProvider" @saving="providerSaving = $event" />
					</template>
					<template v-else-if="providerStatus?.ready && state.step === 'launch-main'">
						<p class="lead">{{ t('Your model service is connected. You are ready to start.') }}</p>
						<div class="launch-summary">
							<div><span>{{ t('Model service') }}</span><strong>{{ providerDisplayName(providerStatus.provider) }}</strong></div>
							<div v-if="providerStatus.host"><span>{{ t('GitHub account host') }}</span><strong>{{ providerStatus.host }}</strong></div>
						</div>
						<div class="actions"><button class="primary-button" :disabled="busy || providerSaving" @click="launchMain">{{ busy ? t('Opening your workspace…') : t('Start chatting') }}</button></div>
					</template>
					<template v-else>
						<p class="lead" role="status">{{ busy ? t('Preparing your workspace…') : t('Continue setting up your workspace.') }}</p>
						<div v-if="!busy" class="actions"><button class="primary-button" @click="continueMain()">{{ t('Retry setup') }}</button></div>
					</template>
				</div>

				<DesktopRoleSettings v-if="state.mode === 'child' && childStep === 0" />
				<div v-if="actionError" class="notice error-notice action-error" role="alert">
					<strong>{{ actionError }}</strong>
					<span>{{ t('Your setup progress is saved. Retry this step when ready.') }}</span>
				</div>
			</template>
		</section>
	</main>
</template>

<script setup lang="ts">
import DesktopRoleSettings from './components/DesktopRoleSettings.vue'
import { t } from './i18n.ts'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import ProviderSetup from './ProviderSetup.vue'
import { createModelDefaultsClient } from './model-defaults.ts'
import { createProviderSetupClient, providerDisplayName, type ProviderSetupStatus } from './provider-setup.ts'
import type { InstallationContextV1 } from './installation-context.ts'
import shadowLogo from './assets/shadow-logo.png'
import { childTransportError, isIrohEndpoint } from '../../desktop/src/bootstrap/pairing-transport.ts'
import { decodeChildInvitation } from './device-pairing-invitation.ts'
import {
	commitMainDirectoryChoice,
	loadMainDirectorySelection,
	MAIN_LAUNCH_PORT,
	type NativeDirectorySelection,
	type ShadowDesktopApi,
	type WizardState,
} from './desktop-bootstrap.ts'

const LOCAL_EXECUTOR_KEY = 'shadow.bootstrap.local-executor'

function loadLocalExecutorChoice(): boolean {
	try {
		return window.localStorage.getItem(LOCAL_EXECUTOR_KEY) !== 'false'
	} catch {
		return true
	}
}

const props = defineProps<{
	api: ShadowDesktopApi
	initialState: WizardState | null
	loadError?: boolean
}>()

const emit = defineEmits<{
	complete: []
	'retry-load': []
}>()

const state = ref(props.initialState)
// Require an explicit Continue before writing to a previously selected directory.
const resumeMain = ref(props.initialState?.mode === 'main' && ['choose-data-directory','initialize-main'].includes(props.initialState.step))
const selectedRole = ref<'main' | 'child'>(resumeMain.value ? 'main' : 'child')
const customDirectory = ref(false)
const automaticDirectory = ref(false)
const providerContext = ref<InstallationContextV1 | null>(null)
const providerStatus = ref<ProviderSetupStatus | null>(null)
// Missing credentials are the normal first-run state, not an error the user caused.
const providerFormStatus = computed(() => {
	const status = providerStatus.value
	return status && ['missing_credentials', 'missing_base_url'].includes(status.reason ?? '')
		? { ...status, reason: undefined } : status
})
const providerSaving = ref(false)
const lifetime = new AbortController()
onBeforeUnmount(() => lifetime.abort())
const directorySelection = ref<NativeDirectorySelection | null>(null)
const directoryPath = ref('')
const localExecutor = ref(props.initialState?.mode === 'main'
	? props.initialState.localExecutor ?? loadLocalExecutorChoice()
	: true)
const busy = ref(false)
const actionError = ref('')
const executionConsent = ref(false)
const childSaved = ref(false)
const childSetupBlocked = ref(true)
const childFingerprint = ref('')
const manualPairing = ref(false)
const invitationText = ref('')
const invitationPreview = computed(() => {
	if (!invitationText.value.trim()) return { endpoint: '', error: '' }
	try { return { ...decodeChildInvitation(invitationText.value), error: '' } }
	catch (error) { return { endpoint: '', error: error instanceof Error ? error.message : t('Invalid Child invitation.') } }
})
const childStep = ref(0)
const endpoint = computed(() => manualPairing.value ? child.value.endpoint : invitationPreview.value.endpoint)
const savedEndpoint = ref('')
const encrypted = computed(() => !manualPairing.value && isIrohEndpoint(endpoint.value))
const targetError = computed(() => {
	if (manualPairing.value && isIrohEndpoint(endpoint.value)) return t('Paste the complete invitation for encrypted pairing.')
	if (endpoint.value && savedEndpoint.value && endpoint.value.replace(/\/+$/, '') !== savedEndpoint.value) {
		return t('To pair again, use an invitation from the saved Main: {endpoint}', { endpoint: savedEndpoint.value })
	}
	return invitationPreview.value.error
})
const transportError = computed(() => childTransportError(endpoint.value, child.value.allowInsecureLocalTransport))
const child = ref({ endpoint: '', offerId: '', pin: '', displayName: '', dataDir: '', workdir: '', allowInsecureLocalTransport: false })

function togglePairingMode() {
	manualPairing.value = !manualPairing.value
	invitationText.value = ''
	child.value.offerId = ''
	child.value.pin = ''
	actionError.value = ''
}

const joining = computed(() => !props.loadError && !!state.value && (state.value.mode !== 'main' || resumeMain.value))
const canAdvance = computed(() => {
	if (busy.value) return false
	if (selectedRole.value === 'main') return true
	if (state.value?.mode === 'child' && childSetupBlocked.value) return false
	if (!endpoint.value || targetError.value) return false
	if (manualPairing.value && (!child.value.offerId.trim() || !/^\d{6}$/.test(child.value.pin))) return false
	if (childStep.value === 0) return true
	if (!child.value.displayName.trim()) return false
	return childStep.value === 1 || (executionConsent.value && !transportError.value
		&& !!child.value.dataDir.trim() && !!child.value.workdir.trim())
})

function backToInvitation() {
	childStep.value = 0
	executionConsent.value = false
	child.value.allowInsecureLocalTransport = false
}

function goBack() {
	if (busy.value) return
	if (childStep.value === 1) backToInvitation()
	else {
		executionConsent.value = false
		childStep.value = 1
	}
}

async function advance() {
	if (!canAdvance.value) return
	if (childStep.value === 2) return pairChild()
	if (childStep.value === 1) {
		childStep.value = 2
		return
	}
	actionError.value = ''
	if (resumeMain.value) {
		resumeMain.value = false
		if (state.value?.step === 'choose-data-directory') await loadDirectory()
		else await continueMain()
		return
	}
	if (state.value?.mode === null) await chooseRole()
	if (state.value?.mode === 'child' && canAdvance.value) childStep.value = 1
}

const currentStepIndex = computed(() => {
	if (joining.value) return childStep.value
	if (state.value?.mode !== 'main' || ['choose-data-directory', 'initialize-main'].includes(state.value.step)) return 0
	return providerStatus.value?.ready && state.value.step === 'launch-main' ? 2 : 1
})
const progressLabel = computed(() => t('Step {value1} of {length}', { value1: currentStepIndex.value + 1, length: 3 }))
const progressPercent = computed(() => ((currentStepIndex.value + 1) / 3) * 100)
const heading = computed(() => {
	if (props.loadError) return t('Connect to desktop')
	if (resumeMain.value) return t('Continue setting up your workspace.')
	if (state.value?.mode === null) return t('How will you use Shadow on this computer?')
	if (state.value?.mode === 'child') return t('Connect this device')
	if (state.value?.step === 'choose-data-directory' && !automaticDirectory.value) return t('Choose a data folder')
	if (state.value?.step === 'initialize-main' || state.value?.step === 'choose-data-directory') return t('Preparing your workspace…')
	return currentStepIndex.value === 2 ? t('You are ready') : t('Connect a model service')
})

async function reloadSavedProgress(): Promise<void> {
	try {
		const saved = await props.api.bootstrap.load()
		if (!lifetime.signal.aborted) state.value = saved
	} catch { /* Keep the last known step while Desktop is unreachable. */ }
}

async function run(
	operation: () => Promise<WizardState>,
	failureMessage = t('This step could not be completed.'),
): Promise<void> {
	busy.value = true
	actionError.value = ''
	try {
		state.value = await operation()
	} catch {
		await reloadSavedProgress()
		actionError.value = failureMessage
	} finally {
		busy.value = false
	}
}

async function chooseRole(): Promise<void> {
	if (busy.value) return
	automaticDirectory.value = selectedRole.value === 'main' && !customDirectory.value
	await run(() => props.api.bootstrap.dispatch(selectedRole.value === 'main'
		? { type: 'select-role', mode: 'main', localExecutor: localExecutor.value }
		: { type: 'select-role', mode: 'child' }))
	if (lifetime.signal.aborted) return
	if (state.value?.mode === 'main') {
		if (customDirectory.value) await loadDirectory()
		else await continueMain()
	} else await loadChild()
}

async function retryChildInfo() {
	actionError.value = ''
	await loadChild()
}

async function loadChild(): Promise<void> {
	if (state.value?.mode !== 'child') return
	busy.value = true
	try {
		if (!props.api.bootstrap.childSetup) throw new Error('unsupported')
		const info = await props.api.bootstrap.childSetup()
		child.value = { ...child.value, endpoint: child.value.endpoint || info.endpoint, dataDir: info.dataDir,
			workdir: info.workdir, displayName: child.value.displayName || info.displayName, allowInsecureLocalTransport: false }
		savedEndpoint.value = info.endpointPinned || (state.value.step === 're-pair-child' && info.saved) ? info.endpoint : ''
		if (isIrohEndpoint(savedEndpoint.value)) manualPairing.value = false
		childSaved.value = info.saved || !!info.identityIssue
		childSetupBlocked.value = !!info.identityIssue
		if (info.identityIssue) actionError.value = t('Child identity conflicts with the saved configuration or cannot be read. Restore the matching Child configuration; existing identity data is retained.')
		childFingerprint.value = info.fingerprint ?? ''
	} catch {
		childSetupBlocked.value = true
		actionError.value = t('Child settings could not be loaded. Check the saved Child configuration and folder permissions, or update the desktop build. Existing identity data is retained.')
	} finally { busy.value = false }
}

async function pickChildFolder(field: 'dataDir' | 'workdir'): Promise<void> {
	try {
		const path = await props.api.folders?.selectDirectory()
		if (path) child.value[field] = path
	} catch { actionError.value = t('The directory picker failed. Enter a full absolute path or retry Browse.') }
}

async function pairChild(): Promise<void> {
	if (busy.value || childSetupBlocked.value || !executionConsent.value || targetError.value || transportError.value) return
	busy.value = true
	actionError.value = ''
	try {
		if (!props.api.bootstrap.pairChild) throw new Error(t('Child pairing requires a current desktop build.'))
		const invitation = manualPairing.value ? child.value : decodeChildInvitation(invitationText.value)
		if (!child.value.displayName.trim()) throw new Error(t('Your invitation or device name is invalid. Go back and check the details.'))
		const result = await props.api.bootstrap.pairChild({ ...child.value,
			...(encrypted.value ? { irohInvitation: invitationText.value.trim(), allowInsecureLocalTransport: false } : {}),
			endpoint: invitation.endpoint, offerId: invitation.offerId, pin: invitation.pin, executionConsent: true })
		if (!result.ok) throw new Error(t('Child setup could not be saved. Retry this step.'))
		state.value = result.state
		// Main needs the public fingerprint for approval. The successful IPC reply
		// starts Child in the background but is not an approval from Main.
		childFingerprint.value = ''
		await loadChild()
	} catch (error) {
		actionError.value = error instanceof Error ? error.message : t('Pairing failed. Check Main and retry.')
		await loadChild()
		backToInvitation()
	} finally {
		child.value.pin = ''
		invitationText.value = ''
		busy.value = false
	}
}
function useDirectorySelection(selection: NativeDirectorySelection): void {
	directorySelection.value = selection
	directoryPath.value = selection.displayPath ?? selection.displayName
}

async function loadDirectory(): Promise<void> {
	if (state.value?.mode !== 'main' || state.value.step !== 'choose-data-directory') return
	busy.value = true
	try {
		const selection = await loadMainDirectorySelection(props.api, directorySelection.value)
		if (selection) useDirectorySelection(selection)
	} catch {
		actionError.value = t('The saved or default directory could not be loaded. Enter a full path, or browse for a writable folder.')
	} finally {
		busy.value = false
	}
}

onMounted(async () => {
	if (resumeMain.value) return
	if (state.value?.mode === 'main' && state.value.step !== 'choose-data-directory') await continueMain()
	else { await loadDirectory(); await loadChild() }
})

async function pickDirectory(): Promise<void> {
	actionError.value = ''
	busy.value = true
	try {
		const selection = await props.api.selectDirectory()
		if (selection) useDirectorySelection(selection)
	} catch {
		actionError.value = t('The directory picker could not be opened. Enter a full path above, or try Browse again.')
	} finally {
		busy.value = false
	}
}

async function commitDirectory(): Promise<void> {
	if (busy.value || (!directoryPath.value.trim() && !directorySelection.value)) return
	await continueMain(true)
}

async function continueMain(useChosenDirectory = false): Promise<void> {
	if (busy.value || state.value?.mode !== 'main') return
	busy.value = true
	actionError.value = ''
	try {
		lifetime.signal.throwIfAborted()
		if (state.value.step === 'choose-data-directory') {
			if (!useChosenDirectory) {
				const selection = await loadMainDirectorySelection(props.api, directorySelection.value)
				lifetime.signal.throwIfAborted()
				if (!selection) throw new Error('Directory selection unavailable')
				useDirectorySelection(selection)
			}
			const result = await commitMainDirectoryChoice(props.api, directoryPath.value, directorySelection.value)
			lifetime.signal.throwIfAborted()
			if (!result.ok) throw new Error('Directory setup failed')
			state.value = result.state
			directorySelection.value = null
		}
		if (state.value.mode === 'main' && state.value.step === 'initialize-main') {
			const result = await props.api.bootstrap.initializeMain()
			lifetime.signal.throwIfAborted()
			if (!result.ok) throw new Error('Initialization failed')
			state.value = result.state
		}
		await connectProviderRuntime()
	} catch (error) {
		await reloadSavedProgress()
		if (state.value?.step === 'choose-data-directory') automaticDirectory.value = false
		if (!lifetime.signal.aborted) actionError.value = t('Setup could not finish. Check the data folder permissions and desktop connection, then retry. Existing data is preserved.')
	} finally { busy.value = false }
}

async function connectProviderRuntime(): Promise<void> {
	if (!props.api.bootstrap.prepareProvider) {
		actionError.value = t('Update and restart Desktop to connect a model service during setup.')
		return
	}
	const result = await props.api.bootstrap.prepareProvider({ localExecutor: localExecutor.value, port: MAIN_LAUNCH_PORT })
	lifetime.signal.throwIfAborted()
	if (!result.ok || result.context.mode !== 'main') throw new Error('Runtime unavailable')
	providerContext.value = result.context
	await checkProvider()
}

async function checkProvider(): Promise<void> {
	if (!providerContext.value) throw new Error('Runtime unavailable')
	const status = await createProviderSetupClient(providerContext.value.apiBase).status(lifetime.signal, true)
	lifetime.signal.throwIfAborted()
	providerStatus.value = status
	if (status.ready && state.value?.step === 'configure-provider') {
		state.value = await props.api.bootstrap.dispatch({ type: 'provider-configured' })
	}
}

async function prepareProvider(): Promise<void> {
	if (busy.value) return
	busy.value = true
	actionError.value = ''
	try { await connectProviderRuntime() }
	catch { if (!lifetime.signal.aborted) actionError.value = t('The model setup service could not be reached. Check Desktop and retry.') }
	finally { busy.value = false }
}

async function providerConfigured(connection?: ProviderSetupStatus): Promise<void> {
	if (busy.value) return
	busy.value = true
	actionError.value = ''
	try {
		if (connection?.type === 'openrouter' && providerContext.value) {
			// First run needs a usable inherited default; ordinary connection saves leave it alone.
			await createModelDefaultsClient(providerContext.value.apiBase, 'app').save({
				model: connection.model || `openrouter/auto@${connection.provider}`,
			}, lifetime.signal)
		}
		await checkProvider()
		if (!providerStatus.value?.ready) actionError.value = t('Connect a model service before continuing.')
	} catch { if (!lifetime.signal.aborted) actionError.value = t('The model setup service could not be reached. Check Desktop and retry.') }
	finally { busy.value = false }
}

async function launchMain(): Promise<void> {
	if (busy.value || !providerStatus.value?.ready) return
	await run(async () => {
		const result = await props.api.bootstrap.launchMain({ localExecutor: localExecutor.value, port: MAIN_LAUNCH_PORT })
		if (!result.ok) throw new Error('Launch failed')
		return result.state
	}, t('Your workspace could not open. Your settings are saved; retry when ready.'))
	if (state.value?.step === 'complete') emit('complete')
}

</script>

<style scoped>
.setup-shell {
	--ink: var(--c-text);
	--muted: var(--c-text-muted);
	--line: var(--c-border);
	--accent: var(--c-primary-bg);
	--accent-dark: var(--c-primary-bg-hover);
	min-height: 100%;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: safe center;
	box-sizing: border-box;
	height: 100%;
	overflow: auto;
	padding: 32px;
	color: var(--ink);
	background: radial-gradient(circle, var(--c-grid-dot) 1px, transparent 1px) 0 0 / 20px 20px var(--c-bg);
	font-family: inherit;
}
.advanced-setup { margin-top: 22px; }
.advanced-setup > summary { cursor: pointer; color: var(--muted); margin-bottom: 16px; }
.setup-content :deep(.provider-setup) { width: 100%; max-width: none; padding: 0; border: 0; box-shadow: none; }
.setup-content :deep(.provider-setup > .setup-title) { display: none; }
.setup-content :deep(.provider-setup .primary) { background: var(--accent); border-color: var(--accent); }
.setup-panel { box-sizing: border-box; flex: none; width: min(700px, 100%); min-height: 470px; padding: 34px 38px; border: 1px solid var(--line); border-radius: var(--radius-overlay); background: var(--c-bg-card); }
.setup-header { display: grid; grid-template-columns: 44px 1fr auto; gap: 14px; align-items: center; }
.brand-mark { width: 44px; height: 44px; display: block; object-fit: contain; }
h1 { margin: 0; font-size: 24px; font-weight: 600; line-height: 1.2; }
.step-count { color: var(--muted); font-size: 12px; }
.progress-track { height: 3px; margin: 22px 0 30px; overflow: hidden; background: var(--c-bg-muted); }
.progress-track span { display: block; height: 100%; background: var(--accent); }
.setup-content { margin-top: 30px; animation: enter .22s ease-out; }
.progress-track + .setup-content { margin-top: 0; }
.lead { max-width: 65ch; margin: 0 0 24px; color: var(--c-text-secondary); font-size: 15px; line-height: 1.55; }
.brand { display: flex; align-items: center; gap: 10px; margin-bottom: 24px; font-size: 22px; font-weight: 600; letter-spacing: -.035em; }
.brand img { width: 34px; height: 34px; }
.setup-panel.joining { width: min(570px, 100%); padding: 0; min-height: 0; font-size: 13px; overflow-wrap: anywhere; }
.joining .setup-content { margin: 0; padding: 28px 32px; }
.joining h1 { font-size: 20px; line-height: 1.4; }
.joining .lead { margin: 10px 0 22px; font-size: 14px; }
.joining .action-error, .joining :deep(.desktop-role-settings) { margin: 0 24px 24px; }
.joining .primary-button { min-width: 114px; margin-left: auto; display: inline-flex; justify-content: center; align-items: center; gap: 10px; }
.joining .actions { gap: 8px; flex-wrap: wrap; }
.joining .directory-input { box-sizing: border-box; }
.joining .directory-input:read-only { background: var(--c-bg-soft); }
.joining [aria-invalid=true], .field-help[role=alert] { border-color: var(--c-error); color: var(--c-error); }
.joining svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.6; }
.steps { margin: 0; padding: 0; list-style: none; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); font-size: 13px; color: var(--c-text-secondary); }
.steps li { display: flex; gap: 8px; align-items: center; justify-content: center; min-height: 46px; border-bottom: 1px solid var(--line); background: var(--c-bg-soft); padding-inline: 6px; }
.steps li + li { border-left: 1px solid var(--line); }
.steps li[aria-current] { background: var(--c-bg-card); border-bottom-color: transparent; box-shadow: inset 0 2px var(--c-primary); color: var(--c-primary); font-weight: 600; }
.steps svg { flex-shrink: 0; color: var(--c-success); }
.role-list { display: grid; gap: 12px; }
.role-option { display: grid; grid-template-columns: 24px 1fr 18px; align-items: center; gap: 14px; min-height: 82px; box-sizing: border-box; padding: 14px 18px; border: 1px solid var(--line); cursor: pointer; }
.role-option:hover { border-color: var(--c-border-hover); }
.role-option.selected { color: var(--c-primary); border-color: var(--c-primary); background: var(--c-selection-bg); }
.role-option input { accent-color: var(--accent); width: 16px; height: 16px; margin: 0; }
.role-option svg { width: 22px; height: 22px; }
.role-option strong { display: block; margin-bottom: 4px; font-size: 15px; font-weight: 600; }
.role-option small { color: var(--c-text-secondary); font-size: 13px; font-weight: 400; line-height: 1.5; }
.role-option strong small { margin-left: 6px; }
.destination { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding-bottom: 16px; margin-bottom: 20px; border-bottom: 1px solid var(--line); color: var(--c-text-secondary); }
.link { color: var(--c-primary); border: none; background: transparent; padding: 0; cursor: pointer; font-size: 12px; }
.link:hover { text-decoration: underline; }
.child-form > .link { margin-top: 10px; }
.summary { border: 1px solid var(--line); margin: 0; }
.summary div { display: grid; grid-template-columns: 22% 1fr auto; gap: 8px; align-items: center; min-height: 45px; padding: 4px 14px; box-sizing: border-box; }
.summary div + div { border-top: 1px solid var(--line); }
.summary dd { margin: 0; }
.destination span, #child-invitation-help, .summary dd { min-width: 0; overflow-wrap: anywhere; }
.destination span, .summary div:first-child dd:first-of-type { font-family: var(--font-mono, monospace); }
.summary dt, .summary dd:last-child { color: var(--muted); font-size: 12px; }
.actions { display: flex; justify-content: flex-end; margin-top: 26px; }
button { font: inherit; }
.primary-button, .secondary-button { min-height: 40px; padding: 0 18px; border-radius: var(--radius-control); font-size: 13px; font-weight: 650; cursor: pointer; }
.primary-button { color: var(--c-text-on-primary); border: 1px solid var(--accent); background: var(--accent); }
.primary-button:hover:not(:disabled) { background: var(--accent-dark); }
.primary-button:disabled, button:disabled { cursor: not-allowed; opacity: .52; }
.secondary-button { align-self: start; color: var(--ink); border: 1px solid var(--c-control-border); background: var(--c-bg-input); }
.notice { display: grid; gap: 5px; padding: 14px 16px; border-radius: var(--radius-surface); font-size: 13px; line-height: 1.45; }
.notice span { color: var(--c-text-secondary); }
.error-notice { margin-top: 30px; border: 1px solid var(--c-error); background: var(--c-error-bg); color: var(--c-error); }
.error-notice .secondary-button { margin-top: 8px; }
.action-error { margin-top: 20px; }
.field-label { display: block; margin-bottom: 8px; font-size: 12px; font-weight: 700; }
.directory-field { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: start; }
.directory-input { min-width: 0; width: 100%; min-height: 40px; padding: 8px 10px; color: var(--ink); border: 1px solid var(--c-control-border); border-radius: var(--radius-control); background: var(--c-bg-input); font: inherit; font-size: 13px; }
.directory-input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
.directory-input:disabled { color: var(--muted); background: var(--c-bg-muted); }
.field-help { margin: 8px 0 0; color: var(--muted); font-size: 12px; line-height: 1.45; }
.summary-row, .toggle-row { display: flex; justify-content: space-between; gap: 20px; align-items: center; min-height: 62px; padding: 0 16px; border: 1px solid var(--line); border-radius: var(--radius-surface); background: var(--c-bg-soft); font-size: 13px; }
.summary-row span, .launch-summary span { color: var(--muted); }
.provider-options { margin: 0; padding-left: 20px; color: var(--c-text-secondary); font-size: 14px; line-height: 1.55; }
.provider-options li + li { margin-top: 12px; }
input[type="checkbox"] { accent-color: var(--accent); }
summary { cursor: pointer; }
.toggle-row span strong, .toggle-row span small { display: block; }
.toggle-row span small { margin-top: 4px; color: var(--muted); font-size: 12px; }
.role-capability { margin-top: 16px; padding-block: 12px; }
.toggle-row input[role="switch"] { width: 38px; height: 20px; }
.launch-summary { display: grid; grid-template-columns: repeat(3, 1fr); border: 1px solid var(--line); border-radius: var(--radius-surface); overflow: hidden; }
.launch-summary div { display: grid; gap: 6px; padding: 14px 16px; border-right: 1px solid var(--line); font-size: 12px; }
.launch-summary div:last-child { border-right: 0; }
@keyframes enter { from { opacity: 0; transform: translateY(4px); } }
@media (max-width: 620px) {
	.setup-shell { padding: 16px; }
	.setup-panel, .joining .setup-content { min-height: 0; padding: 24px 20px; }
	.steps { font-size: 12px; }
	.steps li { gap: 4px; }
	.role-option { padding: 10px; gap: 8px; }
	.setup-header { grid-template-columns: 40px 1fr; }
	.step-count { grid-column: 2; }
	.launch-summary { grid-template-columns: 1fr; }
	.role-option { min-height: 88px; }
	.launch-summary div { border-right: 0; border-bottom: 1px solid var(--line); }
	.launch-summary div:last-child { border-bottom: 0; }
}
@media (prefers-reduced-motion: reduce) { .setup-content { animation: none; } }
.child-form > .field-label { margin-top: 18px; }
.pairing-fingerprint { display: block; margin-top: 8px; overflow-wrap: anywhere; -webkit-user-select: all; user-select: all; }
.child-fields { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 12px; margin-top: 18px; }
.consent-row { display: flex; align-items: flex-start; gap: 10px; margin-top: 16px; font-size: 13px; line-height: 1.5; }
.consent-row input { flex-shrink: 0; margin-top: 4px; }
@media (max-width: 620px) { .child-fields { grid-template-columns: 1fr; } }
</style>