<template>
  <section v-if="mains.length && session.view.value !== 'paused' && (session.view.value !== 'loading' || session.currentMain?.value)" class="main-picker" :aria-label="t('Saved Mains')">
    <div class="picker-header">
      <strong>{{ t('Saved Mains') }}</strong>
      <button v-if="!pairing && mains.length < mainLimit" type="button" @click="session.addMain()">{{ t('Add Main') }}</button>
    </div>
    <p v-if="choosing">{{ t('Choose which Main to try. For remote access, select one with a configured relay.') }}</p>
    <p v-else>{{ t('When you open or return to the app, it looks for a reachable Main. Adding or switching keeps your saved authorizations.') }}</p>
    <div class="main-list">
      <button v-for="main in mains" :key="main.id" type="button"
        :aria-current="main.id === session.currentMain?.value ? 'true' : undefined"
        :disabled="(pairing && session.busy.value) || (session.view.value === 'connected' && main.id === session.currentMain?.value)"
        @click="session.selectMain(main.id)">
        <span>
          <bdi>{{ main.name }}</bdi> <code v-if="!main.name.endsWith(main.id.slice(0, 8))">{{ main.id.slice(0, 8) }}</code>
          <small v-if="mains.length > 1">{{ main.relay ? t('Relay configured') : t('No relay configured') }}</small>
        </span>
        <span v-if="choosing">{{ t('Connect') }}</span>
        <span v-else-if="main.id === session.currentMain?.value && !pairing">{{ t('Current Main') }}</span>
        <span v-else>{{ t('Switch') }}</span>
      </button>
    </div>
    <p v-if="mains.length >= mainLimit">{{ t('You can save up to 8 Mains. Disconnect one before adding another.') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { t } from './i18n.ts'
import { mainLimit } from './mobile-mains.ts'
import type { MobileSession } from './mobile-client.ts'

const props = defineProps<{ session: MobileSession }>()
const mains = computed(() => props.session.mains?.value ?? [])
const choosing = computed(() => props.session.view.value === 'choosing')
const pairing = computed(() => props.session.view.value === 'pairing')
</script>

<style scoped>
.main-picker { margin: 16px 0; font-size: 14px; }
.picker-header, button { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
p { margin: 6px 0 10px; font-size: 13px; line-height: 1.5; color: var(--c-text-secondary); }
button { min-height: 48px; padding: 8px 12px; font: inherit; text-align: start; color: var(--c-primary); background: var(--c-bg-card); border: 1px solid var(--c-border); cursor: pointer; }
.main-list { max-height: 216px; overflow: auto; }
.main-list button { width: 100%; border-width: 1px 0 0; }
.main-list button:last-child { border-bottom-width: 1px; }
.main-list button[aria-current] { background: var(--c-selection-bg); }
.main-list span:first-child { color: var(--c-text); overflow-wrap: anywhere; }
.main-list span:last-child { flex: none; }
small { display: block; margin-top: 4px; }
code, small { font-size: 12px; color: var(--c-text-secondary); }
button:not(:disabled):hover { background: var(--c-bg-muted); }
button:disabled { color: var(--c-text-secondary); cursor: default; }
button:focus-visible { outline: 2px solid var(--c-primary); outline-offset: -2px; }
</style>
