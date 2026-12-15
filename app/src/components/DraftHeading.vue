<script setup lang="ts">
import { t } from '../i18n.ts'
defineProps<{ projectName?: string }>()
</script>

<template>
  <div class="draft-heading">
    <h1>{{ t('What would you like to work on?') }}</h1>
    <p v-if="projectName" class="draft-scratch">{{ projectName }}</p>
    <div v-if="$slots.default" class="draft-location"><slot /></div>
  </div>
</template>

<style scoped>
.draft-heading { flex-shrink: 0; box-sizing: border-box; width: min(100%, 720px); padding: 0 24px; margin: 0 auto 30px; text-align: center; color: var(--c-text); }
.draft-heading h1 { margin: 0 0 10px; font-size: clamp(19px, 2vw, 26px); font-weight: 500; letter-spacing: -.025em; }
.draft-heading p { margin: 0; color: var(--c-text-secondary); font-size: 13px; line-height: 1.6; }
.draft-location { display: flex; justify-content: center; margin-top: 14px; }
.draft-location :deep(.composer-control) { min-height: 38px; padding: 8px 14px; gap: 8px; border: 1px solid var(--c-border); border-radius: var(--radius-control); background: var(--c-bg-card); font-size: 13px; }
.draft-heading .draft-scratch { margin-top: 14px; }
@media (max-width: 700px) {
  .draft-heading { margin-bottom: 18px; }
}
</style>
