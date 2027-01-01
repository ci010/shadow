/** The display snapshot is metadata, never a host path for remote bindings. */
export interface WorkdirRefV2 {
  version: 2
  nodeId: string
  workdirId: string
  displayName?: string
  displayPathSnapshot?: string
}
