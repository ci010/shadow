<template>
  <div class="member-session">
    <span v-if="owner">{{ t('Owner: {user}', { user: owner }) }}</span>
    <span v-if="!canWriteSession(project, session, localDraft)">{{ t('Read-only') }}</span>
    <span v-if="prefs.readAt">{{ t('Last read: {time}', { time: formatDateTime(prefs.readAt) }) }}</span>
    <button type="button" class="btn btn-sm" :disabled="busy || !teamReady(project)" :aria-pressed="!!prefs.following" @click="toggle">
      {{ prefs.following ? t('Following') : t('Follow') }}
    </button>
    <template v-if="teamErrors.has(project)">
      <span role="alert">{{ t('Could not sync member preferences.') }}</span>
      <button type="button" class="btn btn-sm" @click="refreshTeamState(project)">{{ t('Retry') }}</button>
    </template>
  </div>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { canWriteSession, personal, refreshTeamState, sessionOwner, teamErrors, teamReady, updatePersonal } from '../team.ts'
import { formatDateTime, t } from '../i18n.ts'
const props = defineProps<{ project: string; session: string; localDraft: string }>()
const owner = computed(() => sessionOwner(props.project, props.session, props.localDraft))
const prefs = computed(() => personal(props.project, props.session))
const busy = ref(false)
async function toggle() {
  busy.value = true
  try { await updatePersonal(props.project, props.session, { following: !prefs.value.following }) }
  finally { busy.value = false }
}
</script>
<style scoped>
.member-session { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 4px 12px; font-size: 12px; color: var(--c-text-secondary); border-bottom: 1px solid var(--c-border-soft); overflow-wrap: anywhere; }
button[aria-pressed=true] { color: var(--c-primary); background: var(--c-selection-bg); }
[role=alert] { color: var(--c-error); }
</style>
