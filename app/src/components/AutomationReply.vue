<template>
  <div class="chat-composer automation-reply">
    <div class="composer-box">
      <div class="composer-input">
        <ReferenceComposer v-model="draft" role="textbox" :disabled="sending" :aria-describedby="hint"
          :placeholder="t('Reply to this result…')" :aria-label="t('Reply to this result…')" @keydown="keydown" />
      </div>
      <div class="composer-toolbar">
        <label v-if="state.closed" :id="hint" class="reply-hint">
          <input type="checkbox" v-model="recreate" :disabled="sending" />
          {{ state.closed === 'archived' ? t('Conversation archived. Start a new one.') : t('Conversation deleted. Start a new one.') }}
        </label>
        <span v-else :id="hint" class="reply-hint">{{ t('Sending starts a separate conversation. Future runs are unchanged.') }}</span>
        <HoverInfo :text="t('Send message')" v-slot="{ triggerProps }">
          <button v-bind="triggerProps" type="button" class="composer-send" :aria-label="t('Send message')"
            :disabled="!canSend" :aria-busy="sending" @click="send">
            <span class="w-5 h-5" :class="sending ? 'i-lucide-loader-circle' : 'i-lucide-arrow-up'" aria-hidden="true" />
          </button>
        </HoverInfo>
      </div>
    </div>
    <p v-if="state.failure === 'unknown'" class="composer-error" role="alert">
      {{ t('Delivery uncertain. Check the conversation before sending again.') }}
      <button type="button" class="btn btn-sm" @click="replies.load?.(projectId, runSessionId, runSessionId)">{{ t('Check again') }}</button>
    </p>
    <p v-else-if="draft.length > 16000" class="composer-error" role="alert">{{ t('Shorten your reply to 16,000 characters or fewer.') }}</p>
    <p v-else-if="state.failure === 'workspace'" class="composer-error" role="alert">{{ t('Workspace unavailable. Restore access and retry. Your draft has been kept.') }}</p>
    <p v-else-if="state.failure" class="composer-error" role="alert">{{ t('Could not send your reply. Your draft has been kept.') }}</p>
  </div>
</template>
<script setup lang="ts">
import { computed, reactive, ref, toRefs, useId } from 'vue'
import type { ReplyState } from '../automation-reply.ts'
import { t } from '../i18n.ts'
import type { AutomationReplies, ResultDiscussion } from '../automation-reply.ts'
import ReferenceComposer from './ReferenceComposer.vue'
import HoverInfo from './HoverInfo.vue'

// A reactive link may replace this editor before send() resolves. The owning
// ChatTab decides whether navigation is still appropriate after admission.
const props = defineProps<{ replies: AutomationReplies; projectId: string; runSessionId: string; admitted: (link: ResultDiscussion) => void }>()
const hint = useId()
const state = props.replies.state?.(props.projectId, props.runSessionId)
  ?? reactive<ReplyState>({ draft: '', sending: false, lookup: 'ready' })
const { draft, sending } = toRefs(state)
const recreate = ref(false)
const canSend = computed(() => !sending.value && !!draft.value.trim() && state.lookup === 'ready'
  && draft.value.length <= 16000 && state.failure !== 'unknown' && (!state.closed || recreate.value))
defineExpose({ protectedDraft: () => sending.value || !!draft.value })
function keydown(event: KeyboardEvent) {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) void send()
}
async function send() {
  if (!canSend.value) return
  const admitted = props.admitted
  try {
    const pending = props.replies.send(props.projectId, props.runSessionId, draft.value, !!state.closed && recreate.value)
    sending.value = true
    const link = await pending
    draft.value = ''
    sending.value = false
    admitted(link)
  } catch {
    state.failure ??= 'send'
    recreate.value = false
    sending.value = false
  }
}
</script>
<style scoped src="./chat-composer.css"></style>
<style scoped>
.automation-reply .reference-composer { min-height: 48px; }
.reply-hint { color: var(--c-text-secondary); font-size: 12px; line-height: 1.5; padding-inline: 4px; }
</style>
