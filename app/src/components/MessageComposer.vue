<script setup lang="ts">
import { ref } from 'vue'
import type { ComposerInput } from '../composer-references.ts'
import AudioSetupButton from './AudioSetupButton.vue'
import ReferenceComposer from './ReferenceComposer.vue'

// Forward editor-specific events, accessibility attributes and image bindings to
// the actual input. Hosts own the draft, destination, and submission policy.
defineOptions({ inheritAttrs: false })
const props = defineProps<{
  hint: string
  editorKey?: string
  feedbackTarget?: HTMLElement
  audioBase: string | undefined
  audioDisabled?: boolean
  draftOnly?: boolean
  desktopKey?: symbol
  desktopTurn?: string | null
  realtimeAllowed?: boolean
  visible: boolean
  keyboardActive: boolean
  draftKey: string
  draftRevision?: number
  sessionId?: string
  navigation?: string
}>()
const text = defineModel<string>({ required: true })
const emit = defineEmits<{ autoSend: [text: string]; realtimeText: [text: string, sessionId: string, signal: AbortSignal, desktopKey?: symbol, turn?: string | null]; desktopStop: [key: symbol, turn?: string | null] }>()
const audio = ref<InstanceType<typeof AudioSetupButton>>()
const editor = ref<ComposerInput>()
defineExpose({ editor, cancelAudio: () => audio.value?.cancel() })

function acceptTranscript(transcript: string, autoSend: boolean) {
  if (props.desktopKey || !props.visible || props.audioDisabled || !transcript.trim()) return
  const previous = text.value
  text.value = previous ? `${previous}\n${transcript}` : transcript
  // Continuous dictation is always draft-only. Neither staged text nor slash
  // commands may be submitted as a side effect of recording.
  if (autoSend && !previous && props.keyboardActive && !transcript.trimStart().startsWith('/')) {
    emit('autoSend', transcript)
  }
}
</script>

<template>
  <div class="composer-input">
    <slot name="suggestions" />
    <ReferenceComposer ref="editor" :key="editorKey" v-model="text" role="combobox"
      aria-autocomplete="list" aria-haspopup="listbox" v-bind="$attrs" />
  </div>
  <div class="composer-toolbar">
    <div class="composer-controls"><slot name="controls" /></div>
    <div class="composer-submit">
      <span class="composer-hint" role="status">{{ hint }}</span>
      <slot name="stop" />
      <AudioSetupButton v-if="audioBase" ref="audio" :feedback-target="feedbackTarget" :navigation="navigation" :session-id="sessionId"
        :visible="visible" :keyboard-active="keyboardActive" :api-base="audioBase" :draft-key="draftKey"
        :realtime-allowed="realtimeAllowed" :desktop-key="desktopKey" :desktop-turn="desktopTurn"
        @desktop-stop="(key, turn) => emit('desktopStop', key, turn)" @realtime-text="(value, id, signal, key, turn) => emit('realtimeText', value, id, signal, key, turn)"
        :draft-only="draftOnly" :draft-revision="draftRevision" :disabled="!!audioDisabled" @transcript="acceptTranscript" />
      <slot name="send" />
    </div>
  </div>
</template>

<style scoped src="./chat-composer.css"></style>
