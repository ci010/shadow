<template>
  <section>
    <h2>{{ t('Project subscriptions') }}</h2>
    <div :aria-busy="busy">
      <label v-for="project in team.projects" :key="project.id">
        <input type="checkbox" :checked="project.subscribed" :disabled="busy" @click.prevent="run(() => subscribe(project.id, !project.subscribed))">
        {{ project.name }}
      </label>
    </div>
    <p v-if="error" role="alert">{{ t('Could not sync member preferences.') }} <button class="btn" @click="run(loadTeam)">{{ t('Retry') }}</button></p>
    <p v-else-if="!team.projects.length" role="status">{{ busy ? t('Loading…') : t('No projects available.') }}</p>
  </section>
</template>
<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { loadTeam, subscribe, team } from '../team.ts'
import { t } from '../i18n.ts'
const busy = ref(false)
const error = ref(false)
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = false
  try { await action() } catch { error.value = true } finally { busy.value = false }
}
onMounted(() => run(loadTeam))
</script>
<style scoped>
h2 { margin: 0 0 16px; font-size: 16px; }
label { display: flex; align-items: center; gap: 12px; min-height: 48px; padding: 4px 16px; border: 1px solid var(--c-border); background: var(--c-bg-card); font-size: 14px; overflow-wrap: anywhere; }
label + label { border-top: none; }
input { accent-color: var(--c-primary-bg); }
[role=alert] { color: var(--c-error); }
</style>
