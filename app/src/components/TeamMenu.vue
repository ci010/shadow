<template>
  <Teleport :to="mobile?.accountTarget.value || 'body'" :disabled="!mobile?.enabled.value || !mobile.accountTarget.value">
    <HoverInfo v-slot="{ triggerProps }" :text="`${t('Account')} · ${memberLabel(team.user)}`">
      <button v-bind="{ ...triggerProps, ...triggerAttrs }" type="button" class="member-name" :aria-label="`${t('Account')} · ${memberLabel(team.user)}`"
        @click="position">
        <MemberAvatar :user="team.user" :size="28" />
      </button>
    </HoverInfo>
  </Teleport>
  <Teleport to="body">
    <div v-bind="popoverAttrs" ref="menu" class="account-menu">
      <header><MemberAvatar :user="team.user" :size="34" /><strong>{{ memberLabel(team.user) }}</strong></header>
      <button @click="visit('account', true)"><span class="i-lucide-monitor-smartphone" />{{ t('Add device') }}</button>
      <button @click="visit('account')"><span class="i-lucide-user-round" />{{ t('Account and devices') }}</button>
      <button @click="visit('subscriptions')"><span class="i-lucide-layers" />{{ t('Project subscriptions') }}</button>
      <button v-if="!desktopTeam.role" class="logout" :disabled="busy" @click="logout"><span class="i-lucide-log-out" />{{ t('Sign out') }}</button>
      <p v-if="error" role="alert">{{ t('Could not sign out. Try again.') }}</p>
    </div>
  </Teleport>
</template>
<script setup lang="ts">
import { ref, useId } from 'vue'
import { useRouter } from 'vue-router'
import MemberAvatar from './MemberAvatar.vue'
import HoverInfo from './HoverInfo.vue'
import { useMobileChrome } from '../composables/useMobileChrome.ts'
import { desktopTeam, memberLabel, team } from '../team.ts'
import { identityAction } from '../identity-client.ts'
import { t } from '../i18n.ts'
const mobile = useMobileChrome()
const id = useId()
const popoverAttrs = { id, popover: 'auto' }
const triggerAttrs = { popovertarget: id }
const menu = ref<HTMLElement>()
const router = useRouter()
const busy = ref(false)
const error = ref(false)
function position(event: MouseEvent) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const style = menu.value!.style
  style.top = `${rect.bottom + 4}px`
  style.right = `${Math.max(8, window.innerWidth - rect.right)}px`
  error.value = false
}
function visit(section: string, add = false) {
  menu.value?.hidePopover()
  if (mobile) mobile.menuOpen.value = false
  void router.push({ name: 'settings', params: { section }, query: add ? { add: '1' } : {} })
}
async function logout() {
  busy.value = true
  error.value = false
  try { await identityAction('logout') } catch { error.value = true } finally { busy.value = false }
}
</script>
<style scoped>
.member-name { display: grid; place-items: center; width: 36px; height: 36px; padding: 0; border: 0; background: transparent; cursor: pointer; }
.member-name:hover, .member-name:focus-visible { background: var(--c-bg-muted); }
.account-menu { position: fixed; inset: auto; margin: 0; padding: 6px; width: min(264px, 100vw - 16px); max-height: calc(100dvh - 72px); box-sizing: border-box; background: var(--c-bg-card); color: var(--c-text); border: 1px solid var(--c-border); box-shadow: 0 8px 22px var(--c-shadow); overflow-wrap: anywhere; }
header, .account-menu button { display: flex; width: 100%; box-sizing: border-box; gap: 10px; align-items: center; padding: 10px; }
header { margin-bottom: 4px; border-bottom: 1px solid var(--c-border); font-size: 14px; }
.account-menu button { border: 0; background: none; color: inherit; font-size: 13px; min-height: 38px; cursor: pointer; }
.account-menu button span { font-size: 16px; }
.account-menu .logout { border-top: 1px solid var(--c-border); margin-top: 4px; }
.account-menu button:is(:hover,:focus-visible) { background: var(--c-selection-bg); color: var(--c-primary); }
p { color: var(--c-error); }
@media (max-width: 700px) { .member-name, .account-menu button { min-height: 44px; min-width: 44px; } }
</style>
