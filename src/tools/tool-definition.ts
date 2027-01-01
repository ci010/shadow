/**
 * JSON-Schema-style parameter definition for a tool, compatible with
 * OpenAI function-calling format.
 */
export interface ToolParameters {
  type: 'object'
  properties: Record<string, {
    type: string
    description?: string
    enum?: string[]
    minItems?: number
    maxItems?: number
    items?: {
      type: string
      properties?: Record<string, { type: string; description?: string }>
      required?: string[]
      additionalProperties?: boolean
    }
    default?: unknown
  }>
  required?: string[]
  [key: string]: unknown
}

/**
 * OpenAI function-calling tool definition shape.
 */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: ToolParameters
  }
  optIn?: boolean
}
