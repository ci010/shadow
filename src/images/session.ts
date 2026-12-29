import { createHash } from 'node:crypto'
import type { ExecutionContext } from '../tools/context.ts'
import { ToolOutcomeUnknownError, type ToolResult } from '../tools/tool.ts'
import type { ContentPart } from '../providers/provider.ts'
import { loadImage, storeImage } from './assets.ts'
import { imageRoute, type ImageOptions } from './route.ts'
import { type Generation, type ImageBook, type ImageSession, ImageInputError, newId } from './store.ts'

export interface GenerateArgs {
  action?: 'generate' | 'edit' | 'reroll'
  session?: string; generation?: string; source?: string
  prompt?: string; instructions?: string; title?: string
  model?: string; provider?: string; count?: number
}

export function findSession(book: ImageBook, id: string) {
  const session = book.sessions.find(s => s.id === id)
  if (!session) throw new ImageInputError('Unknown image session in this conversation.')
  return session
}

function resolvePlan(book: ImageBook, args: GenerateArgs, sourceId?: string) {
  const action = args.action ?? 'generate'
  let ref = args.generation ?? (args.source?.startsWith('gen_') ? args.source : undefined)
  let session = args.session ? findSession(book, args.session) : undefined
  if (sourceId) {
    const matches = (session ? [session] : book.sessions).flatMap(s => s.generations.filter(g => g.asset === sourceId && g.status === 'completed'))
    if (matches.length > 1) throw new ImageInputError('This image belongs to several generations. Specify a source generation ID.')
    ref = matches[0]?.id
  }
  if (!session && ref) session = book.sessions.find(s => s.generations.some(g => g.id === ref))
  const previous = session?.generations.find(g => g.id === (ref ?? session.selected))
  if (ref && !previous) throw new ImageInputError('Unknown generation in this image session.')
  if (session && args.title) throw new ImageInputError('Title applies only when starting a new image session.')
  const reroll = action === 'reroll' ? previous : undefined
  if (action === 'reroll' && !reroll) throw new ImageInputError('Specify the generation or a session with a selection to reroll.')
  const parent = action === 'edit' && (!args.source || ref) ? previous : undefined
  if (parent && !parent.asset) throw new ImageInputError('The source generation has no image.')
  const source = reroll ? reroll.source : parent?.asset ?? args.source
  const operation = reroll?.operation ?? (action === 'edit' ? 'edit' : 'generate')
  if ((operation === 'edit') !== !!source) throw new ImageInputError('An edit needs one source image or a selected generation.')
  const prompt = reroll?.prompt ?? args.prompt!
  const instructions = reroll?.instructions ?? args.instructions ??
    (parent && session?.selected !== parent.id ? parent.instructions : session?.instructions) ?? ''
  const effectivePrompt = reroll?.effectivePrompt ?? (instructions ? `${instructions}\n\n${prompt}` : prompt)
  const bound = reroll ?? parent ?? previous ?? session?.generations.at(-1)
  const provider = args.provider ?? bound?.provider
  const model = args.model ?? (provider === bound?.provider ? bound?.model : undefined)
  return { session, operation, source, parent: reroll ? reroll.parent : parent?.id, rerollOf: reroll?.id,
    prompt, instructions, effectivePrompt, provider, model }
}

function receipt(session: ImageSession, gen: Generation, path: string) {
  return { type: 'text' as const, text: JSON.stringify({ session: session.id, generation: gen.id, parent: gen.parent,
    rerollOf: gen.rerollOf, operation: gen.operation, provider: gen.provider, model: gen.model, asset: gen.asset, path }) }
}

/** One admitted tool call can contain multiple independent, sequential paid draws. */
export async function generate(book: ImageBook, dir: string, save: () => Promise<void>, options: ImageOptions,
  context: ExecutionContext, args: GenerateArgs): Promise<ToolResult> {
  const admission = createHash('sha256').update(JSON.stringify([context.imageInputId, context.toolCallId])).digest('hex')
  const prior = book.sessions.find(s => s.generations.some(g => g.admission === admission))
  if (prior) {
    const draws = prior.generations.filter(g => g.admission === admission)
    return `Already admitted; no new requests. ${JSON.stringify({ session: prior.id, generations: draws.map(g => ({ id: g.id, status: g.status, asset: g.asset })) })}`
  }
  const upload = args.source && !args.source.startsWith('gen_') ? await loadImage(dir, args.source, context.signal) : undefined
  const plan = resolvePlan(book, args, upload?.asset.id)
  const input = upload ?? (plan.source ? await loadImage(dir, plan.source, context.signal) : undefined)
  if (input && !['image/png', 'image/jpeg', 'image/webp'].includes(input.asset.mime)) throw new ImageInputError('Edit a PNG, JPEG or WebP image.')
  const target = imageRoute(options, context, { model: plan.model, provider: plan.provider, prompt: plan.effectivePrompt,
    source: input && { bytes: input.bytes, mime: input.asset.mime } })
  const session: ImageSession = plan.session ?? { id: newId('is'), title: args.title ?? plan.prompt.slice(0, 64),
    instructions: plan.instructions, createdAt: Date.now(), generations: [] }
  if (!plan.session) book.sessions.push(session)
  const content: ContentPart[] = []
  for (let i = 0; i < (args.count ?? 1); i++) {
    context.signal.throwIfAborted()
    const g: Generation = { id: newId('gen'), admission, parent: plan.parent, rerollOf: plan.rerollOf,
      operation: plan.operation, source: input?.asset.id, instructions: plan.instructions, prompt: plan.prompt,
      effectivePrompt: plan.effectivePrompt, model: target.model, provider: target.provider, status: 'running', createdAt: Date.now() }
    session.generations.push(g)
    let received = false
    try {
      await save() // persist the admission before any billable dispatch
      const part = await target.send(usage => { g.usage = usage })
      received = true
      const asset = await storeImage(dir, part, context.signal)
      g.asset = asset.id
      g.status = 'completed'
      g.finishedAt = Date.now()
      // Only pick an initial output. Further draws must not move the user's selection.
      session.selected ??= g.id
      await save()
      content.push(receipt(session, g, asset.path), part)
    } catch (error) {
      const uncertain = received || error instanceof ToolOutcomeUnknownError
      g.status = uncertain ? 'unknown' : 'failed'
      g.finishedAt = Date.now()
      await save().catch(() => {}) // previous running record remains non-replayable
      const prefix = `Image session ${session.id}, generation ${g.id}; ${i} completed before this failure. Inspect image_session for saved outputs. `
      if (uncertain) throw new ToolOutcomeUnknownError(prefix + (error instanceof ToolOutcomeUnknownError ? error.message
        : 'Result persistence failed. Charges may have occurred. Do not retry automatically.'))
      if (i > 0) throw new ToolOutcomeUnknownError(prefix + 'Remaining draws were not sent. Do not retry the paid batch automatically.')
      throw new ImageInputError(prefix + 'Request preparation failed. Check the account, storage and source image.')
    }
  }
  return { content }
}
