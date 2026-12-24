<template>
  <div class="chat-composer automation-reply">
    <div class="composer-box">
      <div class="composer-input">
        <ReferenceComposer v-model="draft" role="textbox" :disabled="sending" :aria-describedby="hint"
          :placeholder="t('Reply to this result…')" :aria-label="t('Reply to this result…')" @keydown="keydown" />
      </div>
      <div class="composer-toolbar">
        <span :id="hint" class="reply-hint">{{ t('Sending starts a separate conversation. Future runs are unchanged.') }}</span>
        <HoverInfo :text="t('Send message')" v-slot="{ triggerProps }">
          <button v-bind="triggerProps" type="button" class="composer-send" :aria-label="t('Send message')"
            :disabled="sending || !draft.trim()" :aria-busy="sending" @click="send">
            <span class="w-5 h-5" :class="sending ? 'i-lucide-loader-circle' : 'i-lucide-arrow-up'" aria-hidden="true" />
          </button>
        </HoverInfo>
      </div>
    </div>
    <p v-if="failed" class="composer-error" role="alert">{{ t('Could not send your reply. Your draft has been kept.') }}</p>
  </div>
</template>
<script setup lang="ts">
import { ref, useId } from 'vue'
import { t } from '../i18n.ts'
import type { AutomationReplies, ResultDiscussion } from '../automation-reply.ts'
import ReferenceComposer from './ReferenceComposer.vue'
import HoverInfo from './HoverInfo.vue'

// A reactive link may replace this editor before send() resolves. The owning
// ChatTab decides whether navigation is still appropriate after admission.
const props = defineProps<{ replies: AutomationReplies; projectId: string; runSessionId: string; admitted: (link: ResultDiscussion) => void }>()
const hint = useId()
const draft = ref('')
const sending = ref(false)
const failed = ref(false)
defineExpose({ protectedDraft: () => sending.value || !!draft.value })
function keydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) void send()
}
async function send() {
  if (sending.value || !draft.value.trim()) return
  sending.value = true
  failed.value = false
  try {
    const link = await props.replies.send(props.projectId, props.runSessionId, draft.value)
    draft.value = ''
    sending.value = false
    props.admitted(link)
  } catch {
    failed.value = true
    sending.value = false
  }
}
</script>
<style scoped src="./chat-composer.css"></style>
<style scoped>
.automation-reply .reference-composer { min-height: 48px; }
.reply-hint { color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; padding-inline: 4px; }
</style>
