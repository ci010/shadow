<template>
  <aside class="attention-inspector" :class="{ expanded }" :aria-label="item.title">
    <header>
      <strong>{{ t('Follow up') }}</strong>
      <HoverInfo v-if="item.kind !== 'request' && item.kind !== 'automation'" :text="followLabel" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" :aria-label="followLabel" :aria-pressed="!!pref.following"
          @click="emit('save', { following: !pref.following })">
          <span :class="pref.following ? 'i-lucide-bookmark-check' : 'i-lucide-bookmark'" aria-hidden="true" />
        </button>
      </HoverInfo>
      <HoverInfo :text="expandLabel" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" class="inspector-expand" :aria-label="expandLabel" :aria-expanded="expanded" @click="emit('expand')">
          <span :class="expanded ? 'i-lucide-minimize' : 'i-lucide-maximize'" aria-hidden="true" />
        </button>
      </HoverInfo>
      <HoverInfo :text="t('Close')" v-slot="{ triggerProps }">
        <button v-bind="triggerProps" class="inspector-close" :aria-label="t('Close')" @click="emit('close')">
          <span class="i-lucide-x" aria-hidden="true" />
        </button>
      </HoverInfo>
    </header>
    <div ref="scroll" class="inspector-scroll">
      <div class="reading-layout">
        <article :key="item.key" class="selectable-text">
          <div class="source">
            <span class="i-lucide-layers" aria-hidden="true" />{{ item.project }}
            <template v-if="item.kind === 'work' || item.group">
              <span class="i-lucide-chevron-right" aria-hidden="true" />{{ item.kind === 'work' ? t('Follow-up note') : item.group }}
            </template>
            <time v-if="item.at" :datetime="item.at">{{ at }}</time>
          </div>
          <h2 ref="heading" tabindex="-1">{{ item.title }}</h2>
          <div class="context">
            <span class="status" :class="{ needs: kind === 'needs' }">
              <template v-if="priorStatus">{{ priorStatus }} → </template>{{ status }}
            </span>
            <span v-if="item.stale">{{ t('More recent activity in chat') }}</span>
            <span v-if="seen">{{ t('Seen') }}</span>
            <span v-else-if="pref.seen" class="changed">{{ t('Updated since review') }}</span>
          </div>
          <div class="brief-body" v-html="details" />
          <div class="links">
            <button v-if="item.kind === 'automation' || item.destinations.length" class="brief-open" @click="emit('open')">
              {{ item.kind === 'request' ? t('Answer in chat') : t('Open conversation') }}
              <span class="i-lucide-arrow-up-right" aria-hidden="true" />
            </button>
            <RouterLink v-if="item.workKey" :to="{ name: 'project-board', params: { projectId: item.projectId }, query: { work: item.workKey } }">
              {{ t('Open note') }}<span class="i-lucide-arrow-up-right" aria-hidden="true" />
            </RouterLink>
          </div>
        </article>
        <div class="follow-tools">
          <form v-if="draft && draft.key === item.key" class="follow-form" @submit.prevent="canSubmit && emit('submit')">
            <UiSelect v-if="item.destinations.length > 1 || !destination" v-model="draft.session" :disabled="sending" :aria-label="t('Choose a conversation')">
              <option v-if="!destination" disabled :value="draft.session">{{ t('Choose a conversation') }}</option>
              <option v-for="chat in item.destinations" :key="chat.id" :value="chat.id">{{ chat.title }}</option>
            </UiSelect>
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
          <button v-else-if="item.kind !== 'request' && item.destinations.length" class="primary brief-follow" :disabled="sending" @click="emit('begin')">
            {{ t('Follow up') }}
          </button>
          <section v-if="item.destinations.length > 1" class="origins">
            <h3>{{ t('Related records') }}<span>{{ item.destinations.length }}</span></h3>
            <button v-for="chat in item.destinations" :key="chat.id" @click="emit('open', chat.id)">
              <span class="i-lucide-messages-square" aria-hidden="true" />{{ chat.title }}
            </button>
          </section>
          <footer v-if="item.kind !== 'request'">
            <button v-if="item.state !== 'blocked'" class="brief-seen" @click="emit('save', { seen: seen ? undefined : item.version, until: undefined })">
              <span :class="seen ? 'i-lucide-mail' : 'i-lucide-check-check'" aria-hidden="true" />
              {{ seen ? t('Mark as unread') : t('Mark as read') }}
            </button>
            <button @click="emit('defer')">
              <span class="i-lucide-clock" aria-hidden="true" />{{ kind === 'later' ? t('Show now') : t('Remind me tomorrow') }}
            </button>
          </footer>
        </div>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import DOMPurify from 'dompurify'
import type { Choice, Entry, Section } from '../attention-brief.ts'
import { t } from '../i18n.ts'
import { createMarkdown } from '../markdown.ts'
import HoverInfo from './HoverInfo.vue'
import UiSelect from './UiSelect.vue'

const props = defineProps<{
  item: Entry
  kind: Section
  pref: Choice
  draft?: { key: string; session: string; text: string; version: string }
  expanded: boolean
  sending: boolean
  followError: boolean
  status: string
  priorStatus?: string
  at: string
}>()
const emit = defineEmits<{
  close: []; expand: []; open: [session?: string]; save: [patch: Choice]
  defer: []; submit: []; cancel: []; begin: []
}>()
const scroll = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const input = ref<HTMLTextAreaElement>()
watch(() => props.item.key, () => { if (scroll.value) scroll.value.scrollTop = 0 })
defineExpose({
  focus() { heading.value?.focus({ preventScroll: true }) },
  focusDraft() { input.value?.focus() },
})

const seen = computed(() => props.pref.seen === props.item.version)
const followLabel = computed(() => props.pref.following ? t('Unfollow') : t('Follow'))
const expandLabel = computed(() => props.expanded ? t('Collapse reading view') : t('Read full update'))
const destination = computed(() => props.item.destinations.find(chat => chat.id === props.draft?.session))
const canSubmit = computed(() => !props.sending && !!destination.value && props.draft?.key === props.item.key
  && props.draft.version === props.item.version && !!props.draft.text.trim())

// Summaries are untrusted display material. No links, media, embedded apps or tool actions.
const markdown = createMarkdown({ html: false, math: false, breaks: true })
markdown.renderer.rules.image = () => ''
const details = computed(() => DOMPurify.sanitize(markdown.render(props.item.markdown), {
  ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'pre', 'blockquote', 'h1', 'h2', 'h3', 'del'],
  ALLOWED_ATTR: [], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
}))
</script>

<style scoped>
.attention-inspector {
  container: inspector / inline-size;
  display: flex; flex-direction: column; box-sizing: border-box;
  width: min(340px, 100%); height: 100%; min-width: 0; min-height: 0;
  background: var(--c-bg-card); color: var(--c-text); border-inline-start: 1px solid var(--c-border);
  font-size: 14px; line-height: 1.55; overflow-wrap: anywhere;
}
.attention-inspector.expanded { width: 100%; border: none; }
header, button, a, .source, .context, .links, .form-actions, footer, h3 { display: flex; align-items: center; gap: 6px; }
button, a {
  min-height: 34px; padding: 5px 6px; border: none; background: transparent; color: inherit;
  font: inherit; font-size: 13px; text-align: start; line-height: 1.45; text-decoration: none;
}
button, a, textarea, .editor { box-sizing: border-box; border-radius: 0; }
button:enabled:hover, a:hover { background: var(--c-bg-muted); }
:is(button, a, h2):focus-visible { outline: 2px solid var(--c-blue); outline-offset: 1px; }
[class*="i-lucide-"] { flex: none; font-size: 16px; }
header { padding: 17px 16px 17px 24px; gap: 1px; border-bottom: 1px solid var(--c-border-soft); }
header strong { margin-inline-end: auto; font-size: 17px; font-weight: 600; }
header button { justify-content: center; width: 34px; }
header [aria-pressed="true"], .changed, .links, .editor p button { color: var(--c-primary); }
.inspector-scroll { overflow: auto; flex: 1; overscroll-behavior: contain; }
.reading-layout {
  --gutter: clamp(16px, 7cqi, 24px);
  display: flex; flex-direction: column; gap: 16px; box-sizing: border-box;
  min-height: 100%; max-width: 760px; margin: auto; padding: 22px var(--gutter) max(16px, env(safe-area-inset-bottom));
}
.source, .context, .links, .form-actions, footer { flex-wrap: wrap; }
.source, .context, small, h3 span { font-size: 12px; color: var(--c-text-muted); font-weight: 400; }
.source time { margin-inline-start: auto; font-variant-numeric: tabular-nums; }
.source span { font-size: 14px; }
h2 { margin: 14px 0 18px; font-size: 20px; line-height: 1.4; font-weight: 600; }
.context { gap: 4px 10px; }
.status { color: var(--c-text); font-size: 14px; font-weight: 600; }
.status.needs, .editor p { color: var(--c-warn); }
.brief-body { max-height: 32dvh; overflow: auto; color: var(--c-text-body); font-size: 14px; line-height: 1.85; }
.brief-body :deep(p) { margin: .65em 0; }
.brief-body :deep(:is(h1,h2,h3)) { font-size: 1.1em; margin: 1.15em 0 .5em; }
.brief-body :deep(pre) { padding: .7em; background: var(--c-bg-soft); white-space: pre-wrap; }
.brief-body :deep(code) { font-size: .92em; }
.brief-body :deep(:is(ul,ol)) { padding-left: 1.5em; list-style: revert; }
.brief-body :deep(blockquote) { margin-inline: 0; padding-inline-start: 1em; border-inline-start: 1px solid var(--c-border-hover); }
.links, footer, .origins button { margin-inline: -6px; }
.links { margin-top: 4px; }
.links > * { font-weight: 500; font-size: 14px; }
.follow-tools { display: flex; flex-direction: column; gap: 20px; flex: 1; min-width: 0; }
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
.origins { margin-inline: calc(-1 * var(--gutter)); padding: 20px var(--gutter) 0; border-top: 1px solid var(--c-border-soft); }
h3 { justify-content: space-between; font-size: 14px; font-weight: 600; margin: 0 0 10px; }
.origins button { width: calc(100% + 12px); gap: 10px; min-height: 38px; }
footer { margin-top: auto; color: var(--c-text-muted); gap: 4px 10px; }
.expanded .brief-body { max-height: none; overflow: visible; font-size: 16px; }
.expanded h2 { font-size: clamp(22px, 3cqi, 30px); }
@container inspector (min-width: 880px) {
  .expanded .reading-layout {
    display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: clamp(36px, 5cqi, 76px);
    max-width: 1170px; padding: 44px 40px;
  }
  .follow-tools { position: sticky; top: 24px; align-self: start; max-height: calc(100dvh - 160px); overflow: auto; padding: 4px 8px; }
  .origins { margin-inline: 0; padding-inline: 0; }
}
@media (pointer: coarse) {
  textarea { font-size: 16px; }
  button, a { min-height: 44px; }
  header button { width: 44px; }
}
</style>
