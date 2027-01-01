import type { AgentTypeDefinition } from '../types/types.ts'
import type { PromptVersion } from './prompt-version.ts'

export type BehaviorFragments = Readonly<Record<string, string>>
// Missing fragments identifies the historical plain-Markdown format (including sub's partial override).
export type AgentPromptDraft = { scope: string; revision: string; markdown: string; fragments?: BehaviorFragments }

/** Pinned inputs shared by the resolver, renderer and stored session metadata. */
export interface PromptSelection {
  /** Resolved agent type definition (from agent-types registry) */
  agent: AgentTypeDefinition
  promptVersion?: PromptVersion
  promptDraft?: AgentPromptDraft
  subDraft?: { revision: string; markdown: string }
}

export interface SystemPromptSection {
  name: string
  content: string
  characters: number
  /** Optional source classification; mixed sections may leave kind unspecified. */
  kind?: 'information' | 'contract' | 'behavior'
  /** Whether the text is source-authored behavior, not an in-product edit permission. */
  editability?: 'editable' | 'fixed'
  /** Exact separator before this segment; absent on legacy metadata. */
  separatorBefore?: string
}
