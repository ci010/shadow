<template>
  <App v-if="available && !roleActionActive && !confirming" />
  <DesktopFrame v-else>
    <main class="workspace-recovery" aria-labelledby="workspace-title">
      <section class="workspace-recovery-panel">
        <header class="workspace-recovery-heading">
          <img :src="shadowLogo" alt="" aria-hidden="true" draggable="false">
          <h1 id="workspace-title">{{ t('Main workspace') }}</h1>
        </header>
        <p role="status">{{ available ? t('Connected to Main') : checking && !error ? t('Connecting to Main') : t('Main workspace unavailable. Retrying automatically; Child execution role is unchanged.') }}</p>
        <p>{{ t('Your setup is still saved.') }}</p>
        <code v-if="error" class="workspace-error">{{ error }}</code>
        <template v-if="confirming">
          <p>{{ t('For an encrypted connection, paste a new invitation from the same Main after restarting. If this device is still approved, it can update its route without another approval.') }}</p>
          <p>{{ t('For a saved HTTP or HTTPS connection, pair again using the same Main address and protocol. If the device is still approved, ask Main to revoke it in Device management first, then approve the new request.') }}</p>
          <p>{{ t('Restarting stops Child and may interrupt running tasks. Your device identity and folders stay the same.') }}</p>
          <p>{{ t('If automatic restart is unavailable in a development launch, reopen Shadow manually after it closes.') }}</p>
          <p v-if="restartFailed" role="alert">{{ t('Could not restart Child for pairing. Close and reopen Shadow to try again.') }}</p>
          <div class="workspace-actions">
            <button class="btn" :disabled="restarting" @click="confirming = false">{{ t('Cancel') }}</button>
            <button class="btn workspace-confirm" :disabled="restarting" @click="restartForPairing">{{ t('Restart and pair again') }}</button>
          </div>
        </template>
        <div v-else class="workspace-actions">
          <button class="btn workspace-retry" :disabled="checking" @click="connection.refresh">{{ checking ? t('Trying again…') : t('Retry') }}</button>
          <button v-if="reopenChildPairing" class="btn workspace-pair" :disabled="roleActionActive" @click="restartFailed = false; confirming = true">{{ t('Pair again…') }}</button>
        </div>
        <DesktopRoleSettings v-if="!confirming" class="workspace-role-settings" @active="roleActionActive = $event" />
      </section>
    </main>
  </DesktopFrame>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref } from 'vue'
import App from './App.vue'
import DesktopFrame from './DesktopFrame.vue'
import DesktopRoleSettings from './components/DesktopRoleSettings.vue'
import shadowLogo from './assets/shadow-logo.png'
import { t } from './i18n.ts'
import { useLiveClientPool } from './composables/useLiveClient.ts'
import { createChildWorkspaceConnection } from './child-workspace.ts'
import { useProjectResourceStore } from './stores/project.ts'
const props = defineProps<{ apiBase: string }>()
const pool = useLiveClientPool()
const catalog = useProjectResourceStore().owner.acquireCatalog(props.apiBase)
let probed = false
const connection = createChildWorkspaceConnection(props.apiBase, { observeHost: pool.observeHost, async catalogProbe(signal) {
  const pending = probed ? catalog.refresh() : catalog.read()
  probed = true
  await pending
  signal.throwIfAborted()
  if (catalog.state.error || !catalog.state.value) throw new Error('main_workspace_catalog_unavailable')
} })
const { available, checking, error } = connection
const roleActionActive = ref(false)
const reopenChildPairing = window.shadowDesktop?.bootstrap.reopenChildPairing
const confirming = ref(false)
const restarting = ref(false)
const restartFailed = ref(false)
async function restartForPairing() {
  if (!reopenChildPairing || !confirming.value || restarting.value || roleActionActive.value) return
  restarting.value = true
  restartFailed.value = false
  try { await reopenChildPairing(true) }
  catch { restartFailed.value = true; restarting.value = false }
}
onMounted(connection.refresh)
onBeforeUnmount(() => { connection.dispose(); catalog.release() })
</script>
<style scoped>
.workspace-recovery { min-height: 100%; display: grid; place-items: center; padding: 32px 24px; background: var(--c-bg); color: var(--c-text); }
.workspace-recovery-panel { width: min(640px, 100%); min-width: 0; padding: 32px; border: 1px solid var(--c-border); background: var(--c-bg-card); overflow-wrap: anywhere; }
.workspace-recovery-heading { display: flex; align-items: center; gap: 16px; margin-bottom: 20px; }
.workspace-recovery-heading img { width: 40px; height: 40px; flex-shrink: 0; }
.workspace-recovery-heading h1 { margin: 0; font-size: 24px; font-weight: 600; line-height: 1.3; }
.workspace-recovery-panel > p { margin: 8px 0; color: var(--c-text-secondary); font-size: 14px; line-height: 1.6; }
.workspace-error { display: block; margin: 16px 0; padding: 12px; background: var(--c-bg-soft); color: var(--c-text-secondary); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.workspace-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.workspace-recovery-panel > [role="alert"] { color: var(--c-error); }
.workspace-recovery .workspace-role-settings { margin: 28px 0 0; padding: 24px 0 0; border: 0; border-top: 1px solid var(--c-border); border-radius: 0; }
@media (max-width: 480px) {
  .workspace-recovery { padding: 16px; place-items: start center; }
  .workspace-recovery-panel { padding: 20px; }
}
</style>
