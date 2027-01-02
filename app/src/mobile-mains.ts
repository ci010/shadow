import { shallowRef } from 'vue'
import type { CredentialStore, MobileCredentials } from './mobile-client.ts'
import type { ShadowIroh } from './mobile-iroh.ts'

const format = 'shadow-iroh-mains-v1'
export const mainLimit = 8

type Entry = { name: string; grant: MobileCredentials }
function label(name: string) {
  return name.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 32)
}
function saved({ version, expiresAt, accessToken, target, peerId }: MobileCredentials) {
  if (!target || !peerId) throw new Error('Encrypted Main required')
  return { version, expiresAt, accessToken, target, peerId }
}

// One atomic Keystore-backed record. The first entry is the last verified Main;
// neither a discovery reply nor a failed connection changes that preference.
export function createMainProfiles(store: CredentialStore, parse: (value: string) => MobileCredentials) {
  let entries = new Map<string, Entry>()
  const mains = shallowRef<{ id: string; name: string; relay: boolean }[]>([])
  const publish = (next: Map<string, Entry>) => {
    entries = next
    mains.value = Array.from(next, ([id, entry]) => ({
      id, name: entry.name || `Main · ${id.slice(0, 8)}`, relay: !!entry.grant.target?.relayUrl,
    }))
  }
  function read(value: string) {
    const data = JSON.parse(value)
    const next = new Map<string, Entry>()
    if (data?.format === undefined && data?.mains === undefined) {
      let grant: MobileCredentials
      try { grant = parse(value) } catch { return undefined }
      if (grant.target) next.set(grant.target.endpointId, { name: '', grant })
      publish(next)
      return grant
    }
    if (data.format !== format || !Array.isArray(data.mains) || !data.mains.length || data.mains.length > mainLimit) throw new Error('Invalid Main list')
    for (const entry of data.mains) {
      const grant = parse(JSON.stringify(entry.grant))
      if (!grant.target || next.has(grant.target.endpointId) || typeof entry.name !== 'string') throw new Error('Invalid Main')
      next.set(grant.target.endpointId, { name: label(entry.name), grant })
    }
    publish(next)
    return next.values().next().value!.grant
  }
  // The caller serializes writes with load, route updates and disconnect.
  async function commit(next: Map<string, Entry>) {
    if (!next.size) await store.remove()
    else {
      const rows = Array.from(next.values(), ({ name, grant }) => ({ name, grant: saved(grant) }))
      const first = rows[0]!
      const value = JSON.stringify(rows.length === 1 && !first.name ? first.grant : { format, mains: rows })
      await store.set({ value })
    }
    publish(next)
  }
  const canAdd = (id: string) => entries.size < mainLimit || entries.has(id)
  const get = (id: string) => entries.get(id)?.grant
  return {
    mains, read, get, canAdd,
    async save(grant: MobileCredentials, name?: string) {
      const id = grant.target!.endpointId
      if (!canAdd(id)) throw new Error('Too many Main profiles')
      const old = entries.get(id)
      const next = new Map<string, Entry>([[id, { name: label(name ?? '') || old?.name || '', grant }]])
      for (const [key, row] of entries) if (key !== id) next.set(key, row)
      await commit(next)
      return old?.grant
    },
    preferred: () => entries.keys().next().value,
    async remove(id?: string) {
      if (!id && entries.size) throw new Error('Missing Main selection')
      const next = new Map(entries)
      if (id) next.delete(id)
      await commit(next)
    },
    async local(bridge: ShadowIroh, current: string) {
      if (entries.size < 2 || !bridge.discover) return
      try {
        const { endpointIds } = await bridge.discover({ endpointIds: [...entries.keys()] })
        if (!Array.isArray(endpointIds) || !endpointIds.every(id => entries.has(id))) return
        // Never fall back to a remote Main. With several replies, retain
        // the previous selection only when it too is on this LAN.
        if (endpointIds.length === 1) return get(endpointIds[0]!)
        if (endpointIds.includes(current)) return get(current)
      } catch { /* No multicast or changing networks: ask before dialing. */ }
    },
  }
}
