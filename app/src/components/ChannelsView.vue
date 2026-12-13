<template>
  <section class="channels-view" :aria-label="section === 'connections' ? t('Connections') : t('Bots')">
    <header class="view-header">
      <div class="view-header-top">
        <h2>{{ section === 'connections' ? t('Connections') : t('Bots') }}</h2>
        <div class="view-header-actions">
          <RouterLink class="action-link primary" :to="{ name: 'chat', params: { projectId } }">
            <span class="i-lucide-message-square action-icon" aria-hidden="true" />
            <span>{{ t('Configure BOTs in chat') }}</span>
          </RouterLink>
          <RouterLink v-if="section === 'bots'" class="action-link" :to="{ name: 'project-settings', params: { projectId, section: 'connections' } }">
            <span class="i-lucide-plug action-icon" aria-hidden="true" />
            <span>{{ t('Manage platform connections') }}</span>
          </RouterLink>
        </div>
      </div>
      <p class="view-summary">{{ section === 'connections' ? t('Manage platform credentials and connection status here. Multiple BOTs can reuse one connection without sharing their permissions.') : t('Configure BOT behavior and bindings in chat using BOT.md and bot.json in the registered source folder. This page only shows deployment status; it does not maintain a second binding configuration.') }}</p>
      <p class="view-note">{{ t('In chat, describe the BOT and source folder to configure. Review the exact content and permissions before deployment. For credentials, an authorized owner Web chat can open a private connection card; never paste secrets into chat or ordinary ask replies. QQ and Discord chats cannot open this private card.') }}</p>
    </header>
    <p v-if="requestedReviewId" class="review-notice" role="status">{{ t('This link belongs to the retired Discord configuration workflow. No change has been approved or published. Return to chat to inspect the current BOT files and request a new exact deployment confirmation.') }}</p>
    <BotConnectionSetup v-if="section === 'connections'" :key="projectId" :api-base="apiBase" :project-id="projectId" :available="available" :active="active" :requested-connection-id="requestedConnectionId" />
    <section v-else-if="available" class="deployment-inventory">
      <BotPackage v-if="available" :key="projectId" :api-base="apiBase" :project-id="projectId" :active="active" />
    </section>
  </section>
</template>
<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { t } from '../i18n.ts'
import BotConnectionSetup from './BotConnectionSetup.vue'
import BotPackage from './BotPackage.vue'
withDefaults(defineProps<{ apiBase: string; projectId: string; available: boolean; active: boolean; section?: 'bots' | 'connections'; requestedConnectionId?: string; reviewBotId?: string; requestedReviewId?: string }>(), { section: 'bots' })
</script>
<style scoped>
.channels-view { min-width: 0; }
.view-header { margin-bottom: 20px; }
.view-header-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
h2 { margin: 0; font-size: 20px; }
.view-header-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.action-link {
  display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 5px 12px;
  border: 1px solid var(--c-border); background: var(--c-bg-card); color: var(--c-text);
  font-size: 13px; font-weight: 500; text-decoration: none;
}
.action-link:hover { background: var(--c-bg-muted); border-color: var(--c-border-hover); }
.action-link.primary { background: var(--c-primary-bg); border-color: var(--c-primary-bg); color: var(--c-text-on-primary); }
.action-link.primary:hover { background: var(--c-primary-bg-hover); border-color: var(--c-primary-bg-hover); }
.action-icon { width: 14px; height: 14px; flex-shrink: 0; }
.view-summary { margin: 0 0 6px; color: var(--c-text-secondary); font-size: 13px; line-height: 1.6; max-width: 72ch; }
.view-note { margin: 0; color: var(--c-text-muted); font-size: 12px; line-height: 1.6; max-width: 72ch; }
.review-notice { margin: 0 0 16px; padding: 8px 12px; color: var(--c-warn); background: var(--c-warn-bg); font-size: 13px; }
.deployment-inventory { margin-top: 20px; padding-top: 20px; border-top: 1px solid var(--c-border); }
a:focus-visible { outline: 2px solid var(--c-blue); outline-offset: 2px; }
@media (max-width: 700px), (pointer: coarse) { .action-link { min-height: 44px; } }
</style>
