import { isHexCommitId } from './bootstrap-pins.ts'
import type { BranchMergeReceipt, BranchPublishReceipt, FileMutationReceipt } from './client.ts'

const MERGE_OUTCOMES = new Set(['merged', 'fast_forward', 'unchanged'])
const PUBLISH_OUTCOMES = new Set(['published', 'unchanged'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isHexOrNull(value: unknown): value is string | null {
  return value === null || isHexCommitId(value)
}

/**
 * Validates LayerFS 2.x long-form (`detail: true`) publication receipts for
 * `branch.merge` and `branch.publish`.
 *
 * Only domain-valid 2.x receipts settle mutation reservations; generic JSON/ok
 * envelopes or mismatched branch identities are rejected.
 */
export function validateV2PublicationReceipt(
  action: 'merge',
  input: unknown,
  expected: { branch: string },
): BranchMergeReceipt
export function validateV2PublicationReceipt(
  action: 'publish',
  input: unknown,
  expected: { branch: string; sourceCommit?: string },
): BranchPublishReceipt
export function validateV2PublicationReceipt(
  action: 'merge' | 'publish',
  input: unknown,
  expected: { branch: string; sourceCommit?: string },
): BranchMergeReceipt | BranchPublishReceipt {
  if (!isRecord(input)) {
    throw new Error('Missing LayerFS 2.x publication receipt')
  }

  if (action === 'merge') {
    if (
      typeof input.outcome !== 'string' ||
      !MERGE_OUTCOMES.has(input.outcome) ||
      !isHexCommitId(input.commit) ||
      input.branch !== expected.branch ||
      !isHexOrNull(input.parent) ||
      !isHexOrNull(input.second_parent) ||
      !isHexOrNull(input.merge_base) ||
      !isHexCommitId(input.root) ||
      !(input.units_count === null || isNonNegativeSafeInt(input.units_count))
    ) {
      throw new Error('Invalid LayerFS 2.x branch.merge receipt')
    }
    return input as BranchMergeReceipt
  }

  if (
    typeof input.outcome !== 'string' ||
    !PUBLISH_OUTCOMES.has(input.outcome) ||
    !isHexCommitId(input.commit) ||
    input.branch !== expected.branch ||
    !isHexCommitId(input.source_commit) ||
    (expected.sourceCommit !== undefined && input.source_commit !== expected.sourceCommit) ||
    !isHexOrNull(input.base) ||
    !isHexCommitId(input.root)
  ) {
    throw new Error('Invalid LayerFS 2.x branch.publish receipt')
  }
  return input as BranchPublishReceipt
}

/**
 * Validates LayerFS 2.x long-form (`detail: true`) mutation receipts returned
 * by `file.*` and `workspace.commit`.
 */
export function validateV2MutationReceipt(
  input: unknown,
  expected?: { branch?: string },
): FileMutationReceipt {
  if (!isRecord(input)) {
    throw new Error('Missing LayerFS 2.x mutation receipt')
  }
  if (
    typeof input.outcome !== 'string' ||
    input.outcome.length === 0 ||
    !isHexCommitId(input.commit) ||
    typeof input.branch !== 'string' ||
    input.branch.length === 0 ||
    (expected?.branch !== undefined && input.branch !== expected.branch) ||
    !isHexCommitId(input.root)
  ) {
    throw new Error('Invalid LayerFS 2.x mutation receipt')
  }
  return input as FileMutationReceipt
}

/**
 * Legacy v1.1 receipt validator retained temporarily until Stage 2 deletes `bridge.ts`.
 * @deprecated Remove in Stage 2 along with `bridge.ts`.
 */
export function validatePublicationReceipt(
  action: 'merge' | 'publish',
  input: unknown,
  args: { branch?: unknown; ref?: unknown; name?: unknown },
): void {
  const v = input as Record<string, any> | null
  const hex = (s: unknown): s is string => typeof s === 'string' && /^(?:[a-f0-9]{2})+$/.test(s)
  const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('Missing SDK publication receipt')
  if (action === 'merge') {
    if (
      v.kind !== 'Merged' ||
      v.branch !== args.name ||
      typeof v.fastForward !== 'boolean' ||
      !(v.head === null || hex(v.head)) ||
      !hex(v.root) ||
      !hex(v.mergeBase) ||
      !Array.isArray(v.sources) ||
      v.sources.length !== 2 ||
      v.sources[0]?.ref !== args.ref ||
      v.sources[1]?.ref !== args.branch ||
      !v.sources.every((s: any) => hex(s.node)) ||
      !Array.isArray(v.conflicts) ||
      v.conflicts.length !== 0 ||
      !Array.isArray(v.lww) ||
      !Array.isArray(v.units) ||
      !['conflictsTruncated', 'lwwTruncated', 'unitsTruncated'].every((key) => typeof v[key] === 'boolean')
    ) {
      throw Error('Invalid SDK Merged receipt')
    }
    return
  }
  if (v.kind === 'UpToDate' && hex(v.layer)) return
  if (v.kind === 'NoChanges' && hex(v.headLayer)) return
  const layer = v.publishedLayer
  if (
    v.kind === 'Added' &&
    v.source?.branch === args.branch &&
    hex(v.source?.commit) &&
    (args.ref === undefined || args.ref === v.source.commit) &&
    layer &&
    hex(layer.id) &&
    hex(layer.root) &&
    (layer.parent === null || hex(layer.parent)) &&
    count(layer.logical) &&
    count(layer.overwroteCount) &&
    layer.sourceBranch === args.branch &&
    layer.sourceCommit === v.source.commit &&
    hex(v.basedOn) &&
    count(v.overwroteCount) &&
    Array.isArray(v.overwrote) &&
    v.overwrote.every(hex) &&
    typeof v.overwroteHasMore === 'boolean'
  ) {
    return
  }
  throw Error('Invalid SDK publish receipt')
}
