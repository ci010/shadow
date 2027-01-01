export const CONTEXT_WINDOWS = [256000, 512000, 1000000] as const
export type ContextWindow = typeof CONTEXT_WINDOWS[number]
export function isContextWindow(value: unknown): value is ContextWindow {
  return CONTEXT_WINDOWS.some(window => window === value)
}

export interface ThinkingConfig {
  type: 'enabled' | 'disabled'
}

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ReasoningEffort = typeof REASONING_EFFORTS[number]

export interface ExecutionInference {
  model: string
  reasoningEffort?: ReasoningEffort
}

export function parseExecutionInference(value: unknown): ExecutionInference | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { model, reasoningEffort } = value as Record<string, unknown>
  if (typeof model !== 'string' || !model.trim()) return undefined
  return { model, ...(isReasoningEffort(reasoningEffort) ? { reasoningEffort } : {}) }
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORTS.some(effort => effort === value)
}

export function isGptModel(model: string): boolean {
  const unqualified = model.split('@')[0]
  return /(?:^|\/)gpt(?:-|$)/i.test(unqualified)
}

/**
 * Runtime config for the agent loop.
 */
export interface LlmRuntimeConfig {
  /** The model to use for the LLM. */
  model: string
  /** Total token budget the model can hold (prompt + completion). Used by handoff logic. */
  contextWindow: number
  /** The sampling temperature for the model. */
  temperature: number
  /** The thinking model configuration. */
  thinking?: ThinkingConfig
  /** The reasoning effort level for the model. */
  reasoningEffort?: ReasoningEffort
  /** Per-request completion budget — sent to the API as `max_tokens`. Set via agent type frontmatter. */
  maxTokens?: number
}

export type InferenceSettings = Partial<Pick<LlmRuntimeConfig,
  'model' | 'temperature' | 'maxTokens' | 'thinking' | 'reasoningEffort' | 'contextWindow'>>

/** Omitted values inherit, rather than clearing the preceding configuration. */
export function inferenceSettings(value: InferenceSettings | undefined): InferenceSettings {
  return {
    ...(value?.contextWindow !== undefined ? { contextWindow: value.contextWindow } : {}),
    ...(value?.model !== undefined ? { model: value.model } : {}),
    ...(value?.temperature !== undefined ? { temperature: value.temperature } : {}),
    ...(value?.maxTokens !== undefined ? { maxTokens: value.maxTokens } : {}),
    ...(value?.thinking !== undefined ? { thinking: { ...value.thinking } } : {}),
    ...(value?.reasoningEffort !== undefined ? { reasoningEffort: value.reasoningEffort } : {}),
  }
}

export function resolveInferenceSettings(
  defaults: LlmRuntimeConfig, agent?: InferenceSettings, session?: InferenceSettings,
): LlmRuntimeConfig {
  // Context has only global/Project/session layers, not Agent frontmatter.
  const { contextWindow: _agentWindow, ...agentSettings } = inferenceSettings(agent)
  return { ...defaults, ...agentSettings, ...inferenceSettings(session) }
}

interface InferenceCapabilities {
  id: string
  selectable?: boolean
  reasoningEfforts?: readonly string[]
}

export function validateInferenceCapabilities<Model extends InferenceCapabilities>(
  settings: InferenceSettings, defaults: LlmRuntimeConfig, models: readonly Model[],
  catalogModelId = settings.model ?? defaults.model,
): void {
  if (settings.model === undefined && settings.reasoningEffort === undefined) return
  const effective = resolveInferenceSettings(defaults, settings)
  const model = models.find(model => model.id === catalogModelId)
  if (!model) throw new Error(`Model ${effective.model} is not in the current provider catalog. Inspect available models before publishing.`)
  if (model.selectable === false) throw new Error(`Model ${effective.model} is not selectable.`)
  if (effective.reasoningEffort !== undefined && model.reasoningEfforts !== undefined &&
    !model.reasoningEfforts.includes(effective.reasoningEffort)) {
    throw new Error(`Model ${effective.model} does not support reasoningEffort ${effective.reasoningEffort}.`)
  }
}
