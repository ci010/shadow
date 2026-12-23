<template>
  <HoverInfo v-slot="{ triggerProps }" :text="`${t('Account')} · ${team.user}`">
    <button v-bind="triggerProps" type="button" class="member-name" :aria-label="`${t('Account')} · ${team.user}`" aria-haspopup="dialog" @click="open">
      <MemberAvatar :user="team.user" :size="28" />
    </button>
  </HoverInfo>
  <Teleport to="body">
    <dialog ref="dialog" :aria-label="t('Project subscriptions')">
      <header><a href="/account">{{ t('Account') }} · {{ team.user }}</a>
        <button type="button" class="btn btn-sm" @click="dialog?.close()">{{ t('Close') }}</button>
      </header>
      <h2>{{ t('Project subscriptions') }}</h2>
      <label v-for="project in team.projects" :key="project.id">
        <input type="checkbox" :checked="project.subscribed" :disabled="busy" @click.prevent="toggle(project.id, !project.subscribed)">
        {{ project.name }}
      </label>
      <p v-if="error" role="alert">{{ t('Could not sync member preferences.') }}</p>
    </dialog>
  </Teleport>
</template>
<script setup lang="ts">
import { ref } from 'vue'
import MemberAvatar from './MemberAvatar.vue'
import HoverInfo from './HoverInfo.vue'
import { loadTeam, subscribe, team } from '../team.ts'
import { t } from '../i18n.ts'
const dialog = ref<HTMLDialogElement>()
const busy = ref(false)
const error = ref(false)
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = false
  try { await action() } catch { error.value = true } finally { busy.value = false }
}
function open() {
  dialog.value?.showModal()
  void run(loadTeam)
}
function toggle(id: string, checked: boolean) { void run(() => subscribe(id, checked)) }
</script>
<style scoped>
.member-name { display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 0; background: transparent; cursor: pointer; }
.member-name:hover, .member-name:focus-visible { background: var(--c-bg-muted); }
dialog { width: min(360px, 90vw); max-height: 80vh; background: var(--c-bg-card); color: var(--c-text); border: 1px solid var(--c-border); overflow-wrap: anywhere; }
header, label { display: flex; gap: 8px; align-items: center; padding-block: 6px; }
header { justify-content: space-between; border-bottom: 1px solid var(--c-border); }
h2 { font-size: 14px; margin: 12px 0 4px; }
a { color: var(--c-primary); }
p { color: var(--c-error); }
</style>
