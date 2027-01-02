import { createRouter, createWebHashHistory, createWebHistory, type RouteRecordRaw } from 'vue-router'
import { agentDefinitionId } from './knowledge-definitions.ts'
import { microAppNavigation } from './microapp-navigation.ts'
import LogsTab from './components/LogsTab.vue'
import SpansTab from './components/SpansTab.vue'
import ProjectsWorkspace from './components/ProjectsWorkspace.vue'

const routes: RouteRecordRaw[] = [
  { path: '/projects/:projectId/settings/learning', redirect: to => ({ name: 'project-workflows', params: { projectId: to.params.projectId }, query: { workflow: 'schedule:learning:encapsulator' } }) },
  { path: '/', redirect: '/chat' },
  { path: '/chat/:sessionId?', redirect: to => ({ name: 'chat', params: { projectId: 'default', sessionId: to.params.sessionId }, query: to.query }) },
  { path: '/projects/:projectId/chat/:sessionId?', name: 'chat', component: ProjectsWorkspace },
  { path: '/projects/:projectId/workflows', name: 'project-workflows', component: ProjectsWorkspace },
  { path: '/projects/:projectId/board', name: 'project-board', component: ProjectsWorkspace },
  { path: '/projects/:projectId/dashboard', redirect: to => ({ name: 'project-board', params: to.params, query: to.query, hash: to.hash }) },
  { path: '/realtime', name: 'realtime', component: ProjectsWorkspace },
  { path: '/attention', name: 'attention', component: ProjectsWorkspace },
  { path: '/usage', name: 'usage', component: ProjectsWorkspace },
  { path: '/projects', name: 'projects', component: ProjectsWorkspace },
  { path: '/knowledge', redirect: '/projects/default/knowledge' },
  { path: '/projects/:projectId/knowledge', name: 'knowledge', redirect: to => ({
    name: 'chat', params: { projectId: to.params.projectId }, query: { ...to.query, panel: 'knowledge' }, hash: to.hash,
  }) },
  { path: '/projects/:projectId/settings/agents', redirect: to => ({ name: 'agents', params: { projectId: to.params.projectId }, query: to.query, hash: to.hash }) },
  { path: '/projects/:projectId/settings/:section(general|models|connections|bots|secrets)?', name: 'project-settings', component: ProjectsWorkspace },
  { path: '/workspaces', redirect: '/nodes' },
  { path: '/nodes', name: 'nodes', redirect: '/settings/nodes' },
  { path: '/providers', name: 'providers', redirect: '/settings/providers' },
  { path: '/settings/channels', redirect: '/projects/default/settings/connections' },
  { path: '/settings/:section(providers|models|web-search|proxy|audio|sounds|language|nodes|live-connection)?', name: 'settings', component: ProjectsWorkspace },
  { path: '/approvals', redirect: '/nodes' },
  { path: '/agents/:agentName?', redirect: to => ({ name: 'agents', params: { projectId: 'default', agentName: to.params.agentName }, query: to.query, hash: to.hash }) },
  { path: '/projects/:projectId/agents/:agentName?', name: 'agents', redirect: to => {
    const { agent, ...query } = to.query
    const name = to.params.agentName || agent
    return { name: 'knowledge', params: { projectId: to.params.projectId }, query: { ...query, entry: typeof name === 'string' && name ? agentDefinitionId(name) : undefined }, hash: to.hash }
  } },
  { path: '/spans', redirect: '/projects/default/spans' },
  { path: '/projects/:projectId/spans', name: 'spans', component: SpansTab },
  { path: '/logs', redirect: '/projects/default/logs' },
  { path: '/projects/:projectId/logs', name: 'logs', component: LogsTab },
]

const router = createRouter({
  history: import.meta.env.MODE === 'mobile' || location.protocol === 'file:' ? createWebHashHistory() : createWebHistory(),
  routes,
})

// Published app links retain their author conversation path. Apps live in the
// Project dashboard, not the conversation pane. A guard also handles query-only
// navigation when that conversation is already mounted (route redirects do not).
router.beforeEach(microAppNavigation)

export default router
