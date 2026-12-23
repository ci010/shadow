<template>
  <div class="member-session">
    <template v-if="owner">
      <MemberAvatar :user="owner" :size="21" />
      <span class="member-label" :aria-label="t('Owner: {user}', { user: owner })">{{ owner }}</span>
    </template>
    <span v-if="!canWriteSession(project, session, localDraft)" class="read-only">
      <span class="i-lucide-lock-keyhole" aria-hidden="true" />{{ t('Read-only') }}
    </span>
    <HoverInfo v-slot="{ triggerProps }" :text="hint">
      <button v-bind="triggerProps" class="member-follow" type="button" :disabled="busy || !teamReady(project)"
        :aria-label="action" :aria-pressed="!!prefs.following" @click="toggle">
        <span v-if="prefs.following" aria-hidden="true">★</span>
        <span v-else class="i-lucide-star" aria-hidden="true" />
      </button>
    </HoverInfo>
    <HoverInfo v-if="teamErrors.has(project)" v-slot="{ triggerProps }" :text="t('Could not sync member preferences.')">
      <button v-bind="triggerProps" class="retry" type="button" :aria-label="t('Retry')" @click="refreshTeamState(project)">
        <span class="i-lucide-refresh-cw" aria-hidden="true" />
      </button>
    </HoverInfo>
  </div>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import { canWriteSession, personal, refreshTeamState, otherOwner, teamErrors, teamReady, updatePersonal } from '../team.ts'
import { formatDateTime, t } from '../i18n.ts'
import HoverInfo from './HoverInfo.vue'
import MemberAvatar from './MemberAvatar.vue'
const props = defineProps<{ project: string; session: string; localDraft: string }>()
const owner = computed(() => otherOwner(props.project, props.session, props.localDraft))
const prefs = computed(() => personal(props.project, props.session))
const action = computed(() => prefs.value.following ? t('Unfollow') : t('Follow'))
const hint = computed(() => [action.value, owner.value && t('Owner: {user}', { user: owner.value }),
  prefs.value.readAt && t('Last read: {time}', { time: formatDateTime(prefs.value.readAt) })].filter(Boolean).join(' · '))
const busy = ref(false)
async function toggle() {
  busy.value = true
  try { await updatePersonal(props.project, props.session, { following: !prefs.value.following }) }
  finally { busy.value = false }
}
</script>
<style scoped>
.member-session { display: flex; flex: none; align-items: center; gap: 6px; font-size: 12px; white-space: nowrap; color: var(--c-text-secondary); }
.member-label { max-width: 10em; overflow: hidden; text-overflow: ellipsis; font-size: 13px; font-weight: 500; color: var(--c-text); }
.member-label::first-letter { text-transform: uppercase; }
.read-only { display: inline-flex; align-items: center; gap: 4px; margin-inline-start: 4px; }
.member-session button { display: grid; place-items: center; padding: 0; border: none; width: 30px; height: 30px; font-size: 16px; background: transparent; color: inherit; cursor: pointer; }
.member-session button:hover { background: var(--c-bg-muted); }
.member-session button:focus-visible { outline: 2px solid var(--c-primary); }
.member-session .member-follow[aria-pressed=true] { color: var(--c-amber); font-size: 19px; }
.member-session .retry { color: var(--c-error); }
.mobile-member { padding-inline: 12px; }
.mobile-member button { width: 42px; height: 42px; }
@container (max-width: 450px) { .member-label { max-width: 5em; } }
@container (max-width: 290px) { .member-label { display: none; } }
</style>
