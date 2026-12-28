<template>
  <form class="follow-form" @submit.prevent="canSubmit && emit('submit')">
    <UiSelect v-if="item.destinations.length > 1 || !destination" v-model="draft.session" :disabled="sending" :aria-label="t('Choose a conversation')">
      <option v-if="!destination" disabled :value="draft.session">{{ t('Choose a conversation') }}</option>
      <option v-for="chat in item.destinations" :key="chat.id" :value="chat.id">{{ chat.title }}</option>
    </UiSelect>
    <small v-else>{{ item.project }} · {{ destination.title }}</small>
    <div class="editor">
      <textarea ref="input" v-model="draft.text" rows="3" :disabled="sending"
        :aria-label="t('What would you like to follow up on?')" :placeholder="t('What would you like to follow up on?')" />
      <p v-if="item.version !== draft.version" role="alert">
        {{ t('This update changed. Check it before continuing.') }}
        <button type="button" :disabled="sending" @click="draft.version = item.version">{{ t('Review') }}</button>
      </p>
      <div class="form-actions">
        <button type="button" :disabled="sending" @click="emit('cancel')">{{ t('Cancel') }}</button>
        <button class="primary" type="submit" :disabled="!canSubmit">
          {{ t('Open as draft') }}<span class="i-lucide-arrow-up-right" aria-hidden="true" />
        </button>
      </div>
    </div>
    <small>{{ t('Opens an editable draft. Nothing is sent automatically.') }}</small>
    <p v-if="followError" role="alert" class="error">{{ t('The draft could not be added. Your text is still here.') }}</p>
  </form>
</template>
<script setup lang="ts">
import { computed, ref } from 'vue'
import type { Entry } from '../attention-brief.ts'
import { t } from '../i18n.ts'
import UiSelect from './UiSelect.vue'
const props = defineProps<{
  item: Entry
  draft: { key: string; session: string; text: string; version: string }
  sending: boolean
  followError: boolean
}>()
const emit = defineEmits<{ submit: []; cancel: [] }>()
const input = ref<HTMLTextAreaElement>()
defineExpose({ focus: () => input.value?.focus() })
const destination = computed(() => props.item.destinations.find(chat => chat.id === props.draft?.session))
const canSubmit = computed(() => !props.sending && !!destination.value && props.draft?.key === props.item.key
  && props.draft.version === props.item.version && !!props.draft.text.trim())

</script>
<style scoped>
.follow-form { font-size:14px; min-width:0; }
small { color:var(--c-text-muted); line-height:1.6; }
.form-actions,button { display:flex; align-items:center; gap:6px; }
button { font:inherit; color:inherit; border:0; background:none; border-radius:0; padding:6px 8px; cursor:pointer; }
button:hover { background:var(--c-bg-muted); }
.editor p { color:var(--c-warn); }
.follow-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; }
.editor { padding: 12px; background: var(--c-bg-input); border: 1px solid var(--c-control-border); }
.editor:focus-within { border-color: var(--c-blue); outline: 2px solid var(--c-selection-bg); }
textarea {
  display: block; width: 100%; min-height: 84px; resize: vertical; padding: 0 2px;
  color: var(--c-text); background: transparent; font: inherit; line-height: 1.75; outline: none; border: 0;
}
textarea::placeholder { color: var(--c-text-muted); }
.follow-form p { margin: 4px 0; font-size: 13px; }
.error { color: var(--c-error); }
.form-actions { margin-top: 10px; justify-content: space-between; color: var(--c-text-muted); }
.primary { align-self: flex-start; padding-inline: 12px; background: var(--c-primary-bg); color: var(--c-text-on-primary); font-weight: 500; }
.primary:disabled { opacity: .55; cursor: default; }
.primary:enabled:hover { background: var(--c-primary-bg-hover); }
@media (pointer:coarse) { textarea { font-size:16px; } button { min-height:44px; } }
</style>
