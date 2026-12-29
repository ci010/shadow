import { z } from 'zod'
import { loadImage } from '../images/assets.ts'
import type { ImageOptions } from '../images/route.ts'
import { findSession, generate } from '../images/session.ts'
import { ImageInputError, withImageBook, type ImageBook } from '../images/store.ts'
import { isDirectOwnerTurn } from '../sessions/owner-policy.ts'
import type { ExecutionContext } from './context.ts'
import { ToolOutcomeUnknownError, type Tool, type ToolResult } from './tool.ts'

const nonempty = z.string().min(1).max(128_000).refine(v => !!v.trim())
const sid = z.string().regex(/^is_[a-f0-9]{32}$/)
const gid = z.string().regex(/^gen_[a-f0-9]{32}$/)
const draw = z.object({
  action: z.enum(['generate', 'edit', 'reroll']).default('generate'),
  prompt: nonempty.optional(), instructions: z.string().max(32000).optional(),
  title: z.string().trim().min(1).max(160).optional(), session: sid.optional(),
  generation: gid.optional(), source: z.string().min(1).max(4096).optional(),
  provider: z.string().regex(/^[\w.-]{1,100}$/).optional(), model: z.string().regex(/^[\w./:-]{1,160}$/).optional(),
  count: z.number().int().min(1).max(4).optional(),
}).strict().refine(a => a.action === 'reroll'
  ? !!(a.generation || a.session) && !['prompt', 'source', 'instructions', 'provider', 'model', 'title'].some(k => Object.hasOwn(a, k))
  : !!a.prompt && !a.generation && (a.action === 'edit' ? !!(a.source || a.session) : !a.source))

async function run<T>(options: ImageOptions, context: ExecutionContext,
  use: (book: ImageBook, dir: string, save: () => Promise<void>) => Promise<T>): Promise<T | string> {
  if (!isDirectOwnerTurn(context) || !options.ownerSession(context) || !context.imageInputId || !context.toolCallId ||
    context.remoteWorkdir || context.layerfsWorkdir || context.scriptInvocation || context.javascriptInvocation || context.recoveringToolCall) {
    return 'Blocked: image tools require a new owner message in a local private Web session.'
  }
  context.signal.throwIfAborted()
  try {
    const dir = options.sessionDirectory(context.sessionId)
    return await withImageBook(dir, context.sessionId, context.projectId ?? '', (book, save) => use(book, dir, save))
  } catch (error) {
    if (error instanceof ToolOutcomeUnknownError || context.signal.aborted) throw error
    return error instanceof ImageInputError ? `Error: ${error.message}` : 'Error: could not access image history or a valid image in this session’s uploads. Check the path, format and size.'
  }
}

export function createGenerateImageTool(options: ImageOptions): Tool<ToolResult> {
  return {
    name: 'generate_image',
    description: 'Paid image generation in private owner Web chat on explicit request. Generate starts a new image session unless session is supplied. Edit a single source with Copilot, or reroll the same inputs as sibling versions. Use image_session to inspect/select. No automatic retries.',
    parameters: { type: 'object', additionalProperties: false,
      anyOf: [{ required: ['prompt'] }, { required: ['action'], properties: { action: { const: 'reroll' } } }],
      properties: {
        action: { type: 'string', enum: ['generate', 'edit', 'reroll'], default: 'generate' },
        prompt: { type: 'string', description: 'Generation or edit instruction. Omit for reroll.' },
        instructions: { type: 'string', description: 'Creative constraints for this branch, prepended to the prompt. Empty clears them.' },
        session: { type: 'string', description: 'Image session ID; edit/reroll default to its selection.' },
        title: { type: 'string', description: 'Optional name for a new image session.' },
        source: { type: 'string', description: 'Edit only: generation ID, image hash, or file under this conversation’s uploads. Prefer generation ID to preserve lineage.' },
        generation: { type: 'string', description: 'Reroll only: original generation ID. Do not supply a new prompt, model or provider.' },
        count: { type: 'integer', description: '1–4 separate paid draws, only as requested. Default 1.' },
        model: { type: 'string', description: 'Image model ID, not the reasoning model.' },
        provider: { type: 'string', description: 'Saved Copilot or OpenRouter instance; otherwise inherit the branch, then the chat account.' },
      } },
    async execute(args, context) {
      return run(options, context, async (book, dir, save) => {
        const parsed = draw.safeParse(args)
        if (!parsed.success) return 'Error: invalid image arguments. Supply a prompt for generate/edit, or just generation/session and optional count for reroll.'
        return generate(book, dir, save, options, context, parsed.data)
      })
    },
  }
}

const manage = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('inspect'), session: sid, generation: gid.optional(), offset: z.number().int().nonnegative().optional() }).strict(),
  z.object({ action: z.literal('select'), session: sid, generation: gid }).strict(),
  z.object({ action: z.literal('context'), session: sid, instructions: z.string().max(32000) }).strict(),
])

export function createImageSessionTool(options: ImageOptions): Tool {
  return {
    name: 'image_session',
    description: 'Manage this conversation’s image sessions without sending anything to a model. Inspect a tree or a specific generation, select a branch or replace its working instructions.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['list', 'inspect', 'select', 'context'] },
      session: { type: 'string', description: 'Required except for list.' },
      generation: { type: 'string', description: 'Required for select; inspect one generation for exact inputs and local file path.' },
      instructions: { type: 'string', description: 'For context only. Replace working instructions for subsequent draws without changing history.' },
      offset: { type: 'integer', description: 'Inspect: zero-based offset into chronological tree records.' },
    } },
    execute(args, context) {
      return run(options, context, async (book, dir, save) => {
        const parsed = manage.safeParse(args)
        if (!parsed.success) return 'Error: invalid image session arguments.'
        const a = parsed.data
        if (a.action === 'list') return JSON.stringify(book.sessions.map(s => ({ session: s.id, title: s.title, selected: s.selected, count: s.generations.length })))
        const s = findSession(book, a.session)
        if (a.action === 'context') {
          s.instructions = a.instructions
          await save()
          return 'Updated working instructions. Existing generations are unchanged.'
        }
        if (a.generation) {
          const g = s.generations.find(g => g.id === a.generation)
          if (!g) throw new ImageInputError('Unknown generation in this image session.')
          const path = g.asset ? (await loadImage(dir, g.asset, context.signal)).asset.path : undefined
          if (a.action === 'select') {
            if (!path || g.status !== 'completed') throw new ImageInputError('Select a completed generation.')
            s.selected = g.id
            s.instructions = g.instructions
            await save()
            return JSON.stringify({ session: s.id, selected: g.id, path })
          }
          const { admission, ...detail } = g
          return JSON.stringify({ session: s.id, ...detail, path })
        }
        const offset = a.action === 'inspect' ? a.offset ?? 0 : 0
        const nodes = s.generations.slice(offset, offset + 40).map(g => ({ generation: g.id, parent: g.parent, rerollOf: g.rerollOf,
          operation: g.operation, prompt: g.prompt.slice(0, 120), status: g.status, asset: g.asset }))
        return JSON.stringify({ session: s.id, title: s.title, selected: s.selected, instructions: s.instructions,
          count: s.generations.length, offset, nodes })
      })
    },
  }
}
