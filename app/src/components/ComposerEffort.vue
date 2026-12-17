<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import { t } from '../i18n.ts'
import { currentEffort, effortOptions, effortOptionsForModel, reasoningSettingsForEffort, stepEffortChoice, type ReasoningSettings } from '../session-settings.ts'

const props = defineProps<{
  model: string
  settings: ReasoningSettings
  inherited?: ReasoningSettings
  disabled: boolean
  apply: (patch: ReasoningSettings) => void | Promise<void>
}>()
const visible = ref(false)
const direction = ref<'up' | 'down'>('up')
const explicit = computed(() => currentEffort(props.settings))
const effective = computed(() => explicit.value === 'default' ? currentEffort(props.inherited ?? {}) : explicit.value)
const label = computed(() => {
  const value = effortOptions.find(option => option.value === effective.value)!.label
  return explicit.value === 'default' && effective.value !== 'default' ? t('Default · {label}', { label: value }) : value
})
// Default inherits a level; None is an empty meter, not a filled step.
const levels = computed(() => effortOptionsForModel(props.model).filter(option => option.value !== 'default' && option.value !== 'none'))
const filled = computed(() => levels.value.findIndex(option => option.value === effective.value) + 1)
let timer: ReturnType<typeof setTimeout> | undefined
let disposed = false
onBeforeUnmount(() => { disposed = true; clearTimeout(timer) })

async function wheel(event: WheelEvent) {
  if (!event.ctrlKey || !event.deltaY || event.defaultPrevented || event.currentTarget !== document.activeElement) return
  event.preventDefault()
  if (props.disabled || !props.model) return
  direction.value = event.deltaY < 0 ? 'up' : 'down'
  const next = stepEffortChoice(props.model, props.settings, props.inherited ?? {}, direction.value)
  if (next) await props.apply(reasoningSettingsForEffort(next))
  // Show the saved value (also at either limit), never a rejected change.
  if (disposed || (next && explicit.value !== next)) return
  visible.value = true
  clearTimeout(timer)
  timer = setTimeout(() => { visible.value = false }, 1200)
}
defineExpose({ wheel })
</script>

<template>
  <div class="effort-feedback" role="status" aria-atomic="true">
    <Transition name="effort">
      <div v-if="visible" class="effort-meter" :class="direction">
        <div class="readout"><span>{{ t('Effort') }}</span><strong :key="label">{{ label }}</strong></div>
        <div class="segments" aria-hidden="true">
          <span v-for="(level, index) in levels" :key="level.value" :class="{ filled: index < filled }" />
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.effort-feedback { position: absolute; z-index: 3; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%); width: min(236px, 100%); pointer-events: none; user-select: none; }
.effort-meter { padding: 12px 16px 14px; background: var(--c-primary-bg); color: var(--c-text-on-primary); box-shadow: 0 5px 16px var(--c-shadow); }
.readout { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 13px; font-weight: 500; }
.readout strong { font-size: 20px; line-height: 1.2; text-align: end; overflow-wrap: anywhere; }
.segments { display: flex; gap: 4px; margin-top: 9px; }
.segments span { flex: 1; height: 7px; background: currentColor; opacity: .25; }
.segments .filled { opacity: 1; }
@media (prefers-reduced-motion: no-preference) {
  .effort-enter-active, .effort-leave-active { transition: opacity .14s ease-out, transform .14s ease-out; }
  .effort-enter-from, .effort-leave-to { opacity: 0; transform: translateY(5px); }
  .readout strong { animation: step-in .15s ease-out; }
  .down strong { --step-offset: -6px; }
  .segments span { transition: opacity .1s ease-out; }
  @keyframes step-in { from { transform: translateY(var(--step-offset, 6px)); } }
}
</style>
