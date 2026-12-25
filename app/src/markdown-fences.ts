import { fenceLanguage } from './file-highlighting.ts'
import { MAX_CODE, type FenceToken } from './markdown-highlight.ts'

interface Fence {
  pre: HTMLElement
  code: HTMLElement
  language: string
  text: string
  tokens?: FenceToken[]
  fragment?: DocumentFragment
  index: number
}

// One observer, worker and frame budget across all mounted message components.
// Only dispatch one request at a time so scrolling can discard queued work.
const observed = new WeakMap<Element, Fence>()
const visible = new Set<Fence>()
let observer: IntersectionObserver | undefined
let worker: Worker | undefined
let running: Fence | undefined
let frame: number | undefined
let timeout: number | undefined

function schedule() {
  if (visible.size && !running && frame === undefined) frame = requestAnimationFrame(paint)
}

function remove(fence: Fence) {
  observed.delete(fence.pre)
  observer?.unobserve(fence.pre)
  pause(fence)
}

function pause(fence: Fence) {
  visible.delete(fence)
  if (running === fence) {
    // Let a warm worker finish cheaply. A stalled job from a hidden tab must
    // not hold the next tab behind the normal 15s timeout. Keep observing it
    // so re-entering the viewport gets another chance to highlight.
    const instance = worker
    window.setTimeout(() => {
      if (worker === instance && running === fence && !visible.has(fence)) {
        running = undefined
        stopWorker()
      }
    }, 150)
  }
  // Cleanup closures outlive jobs until the next v-html replacement.
  fence.tokens = undefined
  fence.fragment = undefined
  fence.index = 0
  if (!visible.size) {
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    document.removeEventListener('selectionchange', schedule)
  }
}

function stopWorker() {
  window.clearTimeout(timeout)
  worker?.terminate()
  worker = undefined
  if (running) remove(running)
  running = undefined
  schedule()
}

function tokenize(fence: Fence) {
  running = fence
  window.clearTimeout(timeout)
  try {
    if (!worker) {
      const instance = new Worker(new URL('./markdown-highlight-worker.ts', import.meta.url), { type: 'module' })
      worker = instance
      instance.onerror = instance.onmessageerror = () => { if (worker === instance) stopWorker() }
      instance.onmessage = ({ data }: MessageEvent<FenceToken[] | null>) => {
        if (worker !== instance || !running) return
        if (!data) remove(running)
        else if (visible.has(running)) running.tokens = data
        running = undefined
        window.clearTimeout(timeout)
        timeout = window.setTimeout(stopWorker, 60_000)
        schedule()
      }
    }
    worker.postMessage({ language: fence.language, text: fence.text.slice(0, -1) })
    timeout = window.setTimeout(stopWorker, 15_000)
  } catch { stopWorker() }
}

function paint() {
  frame = undefined
  const deadline = performance.now() + 4
  const selection = document.getSelection()
  for (const fence of visible) {
    const { pre, code, text, tokens } = fence
    if (!pre.isConnected) {
      pause(fence) // KeepAlive may reconnect this node later.
      continue
    }
    if (code.parentElement !== pre || code.childElementCount || code.textContent !== text) {
      remove(fence)
      continue
    }
    if (selection?.containsNode(code, true)) {
      document.addEventListener('selectionchange', schedule)
      continue
    }
    if (!tokens) return tokenize(fence)
    // Stage large blocks off-DOM across frames. Never parse worker output as HTML.
    const fragment = fence.fragment ??= document.createDocumentFragment()
    while (fence.index < tokens.length) {
      const token = tokens[fence.index++]!
      if (token.classes && /^s[ld]-[a-f\d]{6}(?: sd-[a-f\d]{6})?$/.test(token.classes)) {
        const span = document.createElement('span')
        span.className = token.classes
        span.textContent = token.text
        fragment.append(span)
      } else fragment.append(token.text)
      if (performance.now() >= deadline) return schedule()
    }
    if (fragment.textContent === text) {
      code.replaceChildren(fragment)
      pre.classList.add('shiki')
    }
    remove(fence)
    return schedule() // at most one DOM commit per frame
  }
}

export function observeFence(pre: HTMLElement, code: HTMLElement, text: string): (() => void) | undefined {
  // Markers may also come from raw sanitized Markdown. Accept only supported
  // grammars on plain code; never replace nested markup, links or controls.
  const language = fenceLanguage(code.dataset.fence ?? '')
  if (!language || code.parentElement !== pre || code.childElementCount || !text.endsWith('\n') || text.length > MAX_CODE + 1) return
  const fence: Fence = { pre, code, language, text, index: 0 }
  observed.set(pre, fence)
  if (typeof IntersectionObserver === 'undefined') {
    visible.add(fence)
    schedule()
  } else {
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) {
        const target = observed.get(entry.target)
        if (!target) continue
        if (entry.isIntersecting) visible.add(target)
        else pause(target)
      }
      schedule()
    })
    observer.observe(pre)
  }
  return () => remove(fence)
}
