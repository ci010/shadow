import type { EditorSide } from './editor-groups.ts'
import type { ProjectTopTabGroup } from './project-top-tabs.ts'

/** Keep the local draggable tabs in their original Project slot on activation. */
export function surroundingProjectTabGroups(
  groups: readonly ProjectTopTabGroup[], projectId: string, projectOrder: readonly string[],
): { before: ProjectTopTabGroup[]; after: ProjectTopTabGroup[] } {
  const index = projectOrder.indexOf(projectId)
  return {
    before: groups.filter(group => projectOrder.indexOf(group.id) < index),
    after: groups.filter(group => projectOrder.indexOf(group.id) >= index),
  }
}

/** Keep project order within the pane that owns each tab, even for inactive projects. */
export function surroundingProjectTabGroupsForSide(
  groups: readonly ProjectTopTabGroup[], projectId: string, projectOrder: readonly string[],
  sideOf: (id: string) => EditorSide | undefined, side: EditorSide,
) {
  const paneGroups = groups.flatMap(group => {
    const tabs = group.tabs.filter(tab => sideOf(tab.id) === side)
    return tabs.length ? [{ ...group, tabs }] : []
  })
  return surroundingProjectTabGroups(paneGroups, projectId, projectOrder)
}
