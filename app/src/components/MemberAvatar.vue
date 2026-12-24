<template>
  <span class="member-avatar" aria-hidden="true" :style="{ '--avatar-hue': hue, '--avatar-size': `${size}px` }">{{ Array.from(displayNameFor(user))[0]?.toUpperCase() }}</span>
</template>
<script setup lang="ts">
import { computed } from 'vue'
import { displayNameFor } from '../team.ts'
const props = defineProps<{ user: string; size: number }>()
// Stable across devices and independent of the order in which people appear.
const hue = computed(() => {
  let hash = 0
  for (const char of props.user) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return [304, 25, 209, 339, 166, 125, 264][hash % 7]
})
</script>
<style scoped>
.member-avatar {
  display: inline-grid; place-items: center; flex: none; width: var(--avatar-size); height: var(--avatar-size);
  border-radius: 50%; font-size: calc(var(--avatar-size) * .53); line-height: 1; font-weight: 600;
  --accent: hsl(var(--avatar-hue) 60% 50%);
  background: color-mix(in srgb, var(--accent) 17%, var(--c-bg-card));
  color: color-mix(in srgb, var(--accent) 46%, var(--c-text));
}
</style>
