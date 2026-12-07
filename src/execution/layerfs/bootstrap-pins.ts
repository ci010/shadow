/**
 * Pinned upstream LayerFS 2.x build inputs and compatibility constants.
 *
 * Baseline audited in docs/layerfs-2x-migration-plan.md:
 * - Repository: https://github.com/Ephemeral-AI-Lab/layerfs
 * - Revision: main HEAD (92 calls, regex grep, cursor paging, layout 4, schema v3)
 *
 * Stage 0 live WSL2 verification may update `revision` and image digests once
 * validated on a target host.
 */
export const LAYERFS_V2_PINS = Object.freeze({
  repository: 'https://github.com/Ephemeral-AI-Lab/layerfs',
  revision: '03bf420c395a68d52d17d14d13ba7a3a001c8365',
  releaseBaselineTag: 'v2.0.0-rc.2',
  releaseBaselineRevision: 'ae1fa30241e98bcff202131723e5717a315cc158',
  toolchain: '1.85.1',
  homeLayoutVersion: 4,
  storeSchemaVersion: 3,
  defaultSandboxWorkspacesCapacity: 16,
  /**
   * Digest-pinned container images used when building or running Linux bundles.
   * Empty digests indicate placeholders to be locked during Stage 0 / operator pin lock.
   */
  images: Object.freeze({
    build: 'rust@sha256:bf7d87666c4da6eace19e06d21bc4859c6e2a5c97a21ac273b0e082112753cf0',
    runtime: 'node@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5',
    sandbox: 'node@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5',
  }),
  /** Verified default Windows WSL2 machine from Stage 0 live smoke. */
  defaultWindowsMachine: 'linux-host' as const,
  /** Minimum host prerequisites for Linux / WSL2 execution. */
  linuxRequirements: Object.freeze({
    minKernelMajor: 5,
    minKernelMinor: 14,
    minGlibcMajor: 2,
    minGlibcMinor: 39,
    minNodeMajor: 22,
    minPythonMajor: 3,
    minPythonMinor: 9,
  }),
} as const)

export type LayerFSV2Pins = typeof LAYERFS_V2_PINS

export function isHexRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
}

export function isHexCommitId(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{2})+$/.test(value)
}
