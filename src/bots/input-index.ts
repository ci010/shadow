import type { InputListener, InputQuery, InputRoute } from '../input/router.ts'

function key({ source, kind }: InputRoute, topic: string) {
  return JSON.stringify([source.type, source.id, kind, topic])
}

/** One DirectoryBots activation snapshot. Only selectors, never execution grants. */
export class BotInputIndex {
  private readonly buckets = new Map<string, InputListener[]>()

  constructor(listeners: readonly InputListener[]) {
    for (const listener of listeners) {
      const address = key(listener, listener.topic)
      const bucket = this.buckets.get(address)
      if (bucket) bucket.push(listener)
      else this.buckets.set(address, [listener])
    }
  }

  candidates(route: InputQuery, enabled: (id: string) => boolean): InputListener[] {
    const result: InputListener[] = []
    // Deduplicate only lookup topics. Target equivalence and conflicts belong to the router.
    for (const topic of new Set([route.topic, ...(route.parents ?? [])])) {
      for (const listener of this.buckets.get(key(route, topic)) ?? []) {
        if (topic !== route.topic && !listener.descendants) continue
        if (enabled(listener.target.id)) {
          result.push({ ...listener, source: { ...listener.source }, target: { ...listener.target } })
        }
      }
    }
    return result
  }
}
