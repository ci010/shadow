import { reactive, ref, shallowReactive, type InjectionKey } from 'vue'

// A workbench scope, never a Project ID or an API scope.
export const APP_EDITOR_SCOPE = '@app'

export type EditorSide = 'left' | 'right'
export interface EditorDescriptor {
  id: string
  projectId: string
  owner: string
  label: string
  activity?: import('./session-activity.ts').ConversationActivity
  icon: string
  closable: boolean
  select(): void
  confirmClose?(): boolean
  close(): void
  commands?: { toggleExplorer?: () => void }
  explorer?: { kind: 'knowledge'; entryId?: string; select(id: string): void }
  conversation?: { sessionId: string; editable: boolean; folderId?: string; touchedFolderIds?: readonly string[] }
}
export interface EditorGroupsOptions {
  /** Optional handler when closing the last active tab in a project falls back to a tab in another project. */
  onCrossProjectActivate?: (id: string) => void
}
/** Resource identity/lifetime is deliberately independent of group placement. */
export function createEditorGroups(options?: EditorGroupsOptions) {
  const onCrossProjectActivate = options?.onCrossProjectActivate
  // File visibility belongs to the workbench, not to the selected Project or tab.
  const filesOpen = ref(false)
  const explorerOpen = (_projectId: string) => filesOpen.value
  function setExplorerOpen(_projectId: string, open: boolean) { filesOpen.value = open }
  const toggleExplorer = (projectId: string) => setExplorerOpen(projectId, !explorerOpen(projectId))
  const descriptors = shallowReactive(new Map<string, EditorDescriptor>())
  const projects = reactive(new Map<string, { left: string[]; right: string[]; selected: Record<EditorSide, string>; active: EditorSide; conversation?: string }>())
  // Multiple source workbenches may reference the same Project resource. Only
  // the first live lease renders it; moving never constructs a second view.
  const views = shallowReactive(new Map<string, symbol[]>())
  const targets = shallowReactive(new Map<string, HTMLElement>())
  function state(projectId: string) {
    if (!projects.has(projectId)) projects.set(projectId, { left: [], right: [], selected: { left: '', right: '' }, active: 'left' })
    return projects.get(projectId)!
  }
  function side(id: string): EditorSide | undefined {
    const descriptor = descriptors.get(id)
    if (!descriptor) return
    const project = state(descriptor.projectId)
    return project.left.includes(id) ? 'left' : project.right.includes(id) ? 'right' : undefined
  }
  function focus(projectId: string, placement: EditorSide) {
    const project = state(projectId)
    project.active = placement
    const id = project.selected[placement], descriptor = descriptors.get(id)
    if (descriptor?.conversation?.editable) project.conversation = id
  }
  function activate(id: string) {
    const descriptor = descriptors.get(id), placement = side(id)
    if (!descriptor || !placement) return
    const project = state(descriptor.projectId)
    project.selected[placement] = id
    focus(descriptor.projectId, placement)
    descriptor.select()
  }
  function open(descriptor: EditorDescriptor, placement: EditorSide = 'left', focus = true) {
    descriptors.set(descriptor.id, descriptor)
    const project = state(descriptor.projectId)
    if (!side(descriptor.id)) project[placement].push(descriptor.id)
    if (focus) activate(descriptor.id)
    else if (!project.selected[placement]) project.selected[placement] = descriptor.id
  }
  function remove(id: string) {
    const descriptor = descriptors.get(id), placement = side(id)
    if (!descriptor || !placement) return
    const project = state(descriptor.projectId), list = project[placement], index = list.indexOf(id)
    list.splice(index, 1)
    if (project.selected[placement] === id) project.selected[placement] = list[Math.min(index, list.length - 1)] ?? ''
    if (!list.length && project.active === placement) project.active = placement === 'left' ? 'right' : 'left'
  }
  function move(id: string, placement: EditorSide) {
    const descriptor = descriptors.get(id)
    if (!descriptor) return
    remove(id)
    state(descriptor.projectId)[placement].push(id)
    activate(id)
  }
  function nextCrossProjectTab(closedProjectId: string, preferredSide: EditorSide): string {
    const order = [...projects.keys()].filter(key => key !== APP_EDITOR_SCOPE)
    if (projects.has(APP_EDITOR_SCOPE)) order.push(APP_EDITOR_SCOPE)
    const closedIndex = order.indexOf(closedProjectId)
    const candidates = closedIndex >= 0
      ? [...order.slice(closedIndex + 1), ...order.slice(0, closedIndex).reverse()]
      : order
    const fallbackSide: EditorSide = preferredSide === 'left' ? 'right' : 'left'
    for (const candidateProjectId of candidates) {
      if (candidateProjectId === closedProjectId) continue
      const candidate = projects.get(candidateProjectId)
      if (!candidate) continue
      const activeId = candidate.selected[candidate.active]
      if (activeId && descriptors.has(activeId) && side(activeId)) return activeId
      const preferredId = candidate.selected[preferredSide] || candidate[preferredSide][0]
      if (preferredId && descriptors.has(preferredId) && side(preferredId)) return preferredId
      const fallbackId = candidate.selected[fallbackSide] || candidate[fallbackSide][0]
      if (fallbackId && descriptors.has(fallbackId) && side(fallbackId)) return fallbackId
    }
    return ''
  }
  function close(id: string, { activateFallback = true } = {}) {
    const descriptor = descriptors.get(id)
    if (!descriptor?.closable || descriptor.confirmClose?.() === false) return
    const project = state(descriptor.projectId)
    const wasActive = project.selected[project.active] === id
    const closedSide = side(id) ?? project.active
    remove(id)
    descriptor.close()
    // Selection belongs to the group, not the closing owner's local tab order.
    // Notify the surviving owner so routes and reference context follow it too.
    if (wasActive && activateFallback) {
      const nextId = project.selected[project.active]
      if (nextId) activate(nextId)
      else {
        const crossProjectId = nextCrossProjectTab(descriptor.projectId, closedSide)
        if (crossProjectId) {
          if (onCrossProjectActivate) onCrossProjectActivate(crossProjectId)
          else activate(crossProjectId)
        }
      }
    }
  }
  function visible(id: string) {
    const descriptor = descriptors.get(id), placement = side(id)
    return !!descriptor && !!placement && state(descriptor.projectId).selected[placement] === id
  }
  function focused(id: string) {
    const descriptor = descriptors.get(id), placement = side(id)
    return visible(id) && !!descriptor && state(descriptor.projectId).active === placement
  }
  function active(projectId: string) {
    const project = state(projectId)
    return descriptors.get(project.selected[project.active])
  }
  return { descriptors, projects, targets, views, explorerOpen, setExplorerOpen, toggleExplorer,
    registerView(id: string, token: symbol) { views.set(id, [...(views.get(id) ?? []), token]) },
    unregisterView(id: string, token: symbol) {
      const remaining = (views.get(id) ?? []).filter(item => item !== token)
      if (remaining.length) views.set(id, remaining)
      else { views.delete(id); remove(id); descriptors.delete(id) }
    },
    state, side, open, focus, activate, move, close, visible, focused,
    unregister(id: string) { remove(id); descriptors.delete(id) },
    active,
    referenceTarget(projectId: string) {
      const id = state(projectId).conversation
      const descriptor = id && side(id) ? descriptors.get(id) : undefined
      return descriptor?.conversation?.editable ? descriptor : undefined
    },
  }
}
export type EditorGroups = ReturnType<typeof createEditorGroups>
export const EditorGroupsKey: InjectionKey<EditorGroups> = Symbol('EditorGroups')
export const EditorOwnerKey: InjectionKey<string> = Symbol('EditorOwner')
