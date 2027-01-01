import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ConfigSchema, type Config } from '../config/schema.ts'
import { ConfigStore, redactConfig, writePrivateFile } from '../config/store.ts'
import { parseModelSpec } from '../providers/aggregated.ts'
import { detectProvider } from '../providers/factory.ts'
import { McpToolIndex } from '../mcp/tool-index.ts'
import { MODEL_DEFAULT_FIELDS, modelDefaultsState, modelFields, patchModelDefaults, type ModelDefaultsPatch } from '../config/model-defaults.ts'
import { WEB_SEARCH_FIELDS, WEB_SEARCH_KEYS, WEB_SEARCH_KEY_PROVIDERS, WebSearchPatchSchema,
  sharedWebSearchConfig, withoutWebSearchConfig, type WebSearchPatch } from '../config/web-search.ts'

type Raw = Record<string, unknown>
const record = (value: unknown): value is Raw => !!value && typeof value === 'object' && !Array.isArray(value)

function withProjectLearning(config: Config, raw: Raw): Config {
  const value = record(raw.learning) ? raw.learning : {}
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new TypeError('Learning enabled must be a boolean')
  for (const interval of [config.learning.reflectIntervalMs, config.learning.encapsulateIntervalMs, config.learning.soulIntervalMs]) {
    if (!Number.isInteger(interval) || interval < 1 || interval > 2_147_483_647) throw new TypeError('Learning intervals must be positive timer intervals')
  }
  const learning = { ...config.learning, enabled: value.enabled !== false }
  return { ...config, learning }
}

function rawConfig(config: Config): Raw {
  return {
    ...config,
    mcp: Object.fromEntries(config.mcp.servers.map(({ name, transport, ...server }) => [name, { ...server, type: transport }])),
  }
}

export interface ProjectConfigOptions {
  configPath: string
  home: string
  getSharedConfig: () => Config
  onChanged?: (config: Config) => void | Promise<void>
}

/** Provider setup may probe a model, but cannot select an project's defaults. */
export class AppProviderConfigStore extends ConfigStore {
  updateProxy(enabled: boolean, signal?: AbortSignal): Promise<Config> {
    if (typeof enabled !== 'boolean') throw new TypeError('Invalid proxy policy')
    return super.update(raw => ({ ...raw, network: { ...(record(raw.network) ? raw.network : {}), proxyEnabled: enabled } }), signal)
  }

  updateWebSearch(patch: WebSearchPatch, signal?: AbortSignal): Promise<Config> {
    const parsed = WebSearchPatchSchema.parse(patch)
    return super.update(raw => {
      const tools = { ...(record(raw.tools) ? raw.tools : {}) }
      if (parsed.provider !== undefined) tools.webSearchProvider = parsed.provider
      for (const provider of WEB_SEARCH_KEY_PROVIDERS) {
        const key = parsed.apiKeys?.[provider]
        if (key !== undefined) tools[WEB_SEARCH_KEYS[provider]] = key ?? ''
      }
      return { ...raw, tools }
    }, signal)
  }

  updateBuiltinPromptVersion(version: NonNullable<Config['builtinPromptVersion']>, signal?: AbortSignal): Promise<Config> {
    return super.update(raw => ({ ...raw, builtinPromptVersion: version }), signal)
  }

  updateCompactV2(enabled: boolean, signal?: AbortSignal): Promise<Config> {
    return super.update(raw => ({ ...raw, agent: { ...(record(raw.agent) ? raw.agent : {}), compactV2: enabled } }), signal)
  }

  async modelDefaults() {
    const raw = await this.read()
    return modelDefaultsState(record(raw.agent) ? raw.agent : {}, ConfigSchema.parse(raw).agent)
  }

  updateModelDefaults(patch: ModelDefaultsPatch, signal?: AbortSignal): Promise<Config> {
    return super.update(raw => ({ ...raw, agent: patchModelDefaults(record(raw.agent) ? raw.agent : {}, patch) }), signal)
  }

  async providerAvailability() {
    const raw = await this.read()
    const parsed = ConfigSchema.parse(raw)
    const providers = Object.entries(parsed.providers).map(([id, pc]) => ({
      id,
      type: pc.type ?? id,
      ...(pc.name ? { name: pc.name } : {}),
      disabled: pc.disabled === true,
    })).sort((a, b) => a.id.localeCompare(b.id))
    return { providers }
  }

  updateProviderDisabled(id: string, disabled: boolean, signal?: AbortSignal): Promise<Config> {
    if (typeof disabled !== 'boolean') throw new TypeError('Invalid provider disabled state')
    return super.update(raw => {
      const providers = record(raw.providers) ? { ...raw.providers } : {}
      const existing = providers[id]
      if (!record(existing)) throw new Error('provider_not_found')
      const next = { ...existing }
      if (disabled) next.disabled = true
      else delete next.disabled
      providers[id] = next
      return { ...raw, providers }
    }, signal)
  }

  override update(mutate: (raw: Raw) => unknown, signal?: AbortSignal): Promise<Config> {
    return super.update(raw => {
      const next = mutate(structuredClone(raw))
      if (!record(next) || !record(next.providers)) throw new TypeError('Provider configuration must be an object')
      return { ...raw, providers: next.providers,
        ...(next.providerSequences !== undefined ? { providerSequences: next.providerSequences } : {}),
      }
    }, signal)
  }
}

/** Persists project-owned settings only; shared provider connections never enter this file. */
export class ProjectConfigStore extends ConfigStore {
  #config?: Config
  #legacy?: Config
  #ownedAgent: Raw = {}
  #inner: ConfigStore
  constructor(private readonly scope: ProjectConfigOptions) {
    super()
    const mcpIndex = new McpToolIndex(scope.home)
    this.#inner = new ConfigStore({
      configPath: scope.configPath,
      getConfig: () => this.current(),
      beforeCommit: async (config, _raw, signal) => {
        for (let offset = 0; offset < config.mcp.servers.length; offset += 3) {
          signal?.throwIfAborted()
          const results = await Promise.allSettled(config.mcp.servers.slice(offset, offset + 3)
            .map(server => mcpIndex.ensure(server, signal)))
          signal?.throwIfAborted()
          const failed = results.find(result => result.status === 'rejected')
          if (failed?.status === 'rejected') throw failed.reason
        }
      },
      onChanged: async (config, raw) => {
        const ownedAgent = record(raw.agent) ? raw.agent : {}
        const merged = this.#merge(withProjectLearning(config, raw), ownedAgent)
        await scope.onChanged?.(merged)
        this.#ownedAgent = structuredClone(ownedAgent)
        this.#config = merged
      },
    })
  }

  get configPath(): string { return this.scope.configPath }

  #merge(config: Config, ownedAgent = this.#ownedAgent): Config {
    const channels = { ...config.channels }
    if (this.#legacy) {
      for (const id of Object.keys(this.#legacy.channels) as Array<keyof Config['channels']>) {
        Object.assign(channels, { [id]: { ...this.#legacy.channels[id], ...config.channels[id] } })
      }
    }
    const shared = this.scope.getSharedConfig()
    const localAgent: Raw = { ...config.agent }
    for (const key of MODEL_DEFAULT_FIELDS) delete localAgent[key]
    const agent = ConfigSchema.shape.agent.parse({
      ...localAgent, ...modelFields(shared.agent), ...modelFields(ownedAgent),
      compactV2: shared.agent.compactV2, workspace: this.scope.home,
    })
    const tools = ConfigSchema.shape.tools.parse({
      ...withoutWebSearchConfig(config.tools), ...sharedWebSearchConfig(shared.tools),
    })
    return { ...config, channels, agent, agentVersionDefaults: shared.agentVersionDefaults, builtinPromptVersion: shared.builtinPromptVersion, providers: shared.providers, tools, network: shared.network }
  }

  async init(legacy?: Config, serializedLegacy?: Raw): Promise<Config> {
    this.#legacy = legacy
    await mkdir(dirname(this.scope.configPath), { recursive: true })
    try {
      await readFile(this.scope.configPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const initial = legacy ?? ConfigSchema.parse({ channels: {}, mcp: {} })
      const { providers: _providers, network: _network, agentVersionDefaults: _versions, builtinPromptVersion: _prompt, ...raw } = serializedLegacy ?? rawConfig(initial)
      if (legacy && !serializedLegacy) raw.channels = {}
      raw.mcp = rawConfig(initial).mcp
      if (record(raw.tools)) raw.tools = withoutWebSearchConfig(raw.tools)
      const parsedModel = parseModelSpec(initial.agent.model)
      const legacyQuickModel = legacy?.providers[parsedModel.provider ?? detectProvider(parsedModel.model)]?.quickModel
      raw.agent = legacy
        ? { ...initial.agent, quickModel: initial.agent.quickModel ?? legacyQuickModel, workspace: this.scope.home }
        : { workspace: this.scope.home }
      writePrivateFile(this.scope.configPath, JSON.stringify(raw, null, 2) + '\n')
    }
    const raw = await this.#inner.read()
    if ('providers' in raw) throw new Error('Project configuration must not contain shared providers')
    const legacyTools = record(raw.tools) ? raw.tools : {}
    if (WEB_SEARCH_FIELDS.some(field => field in legacyTools)) {
      console.warn('[projects] Legacy Project web search settings are ignored. Configure web search in App settings.')
    }
    const parsed = withProjectLearning(ConfigSchema.parse(raw), raw)
    this.#ownedAgent = record(raw.agent) ? structuredClone(raw.agent) : {}
    this.#config = this.#merge(parsed)
    return this.#config
  }

  current(): Config {
    if (!this.#config) throw new Error('ProjectConfigStore.init() must complete first')
    return this.#merge(this.#config)
  }

  async persistedChannels(): Promise<Config['channels']> {
    return ConfigSchema.parse(await this.#inner.read()).channels
  }

  async refreshShared(): Promise<void> {
    await this.#inner.update(raw => raw)
  }

  override async read(): Promise<Raw> {
    return structuredClone(rawConfig(this.current()))
  }

  modelDefaults() {
    return modelDefaultsState(this.#ownedAgent, this.current().agent, this.scope.getSharedConfig().agent)
  }

  updateModelDefaults(patch: ModelDefaultsPatch, signal?: AbortSignal): Promise<Config> {
    return this.updateOwned(raw => raw, signal, patch)
  }

  override async update(mutate: (raw: Raw) => unknown, signal?: AbortSignal): Promise<Config> {
    return this.updateOwned(mutate, signal)
  }

  private async updateOwned(mutate: (raw: Raw) => unknown, signal?: AbortSignal, modelPatch?: ModelDefaultsPatch): Promise<Config> {
    await this.#inner.update(persisted => {
      const previous = rawConfig(this.current())
      const next = mutate(structuredClone(previous))
      if (!record(next)) throw new TypeError('Project configuration must be an object')
      if ('providers' in next && !isDeepStrictEqual(next.providers, previous.providers) &&
        !isDeepStrictEqual(next.providers, redactConfig(previous.providers))) {
        throw new TypeError('Shared providers must be changed through App provider settings')
      }
      if ('builtinPromptVersion' in next && next.builtinPromptVersion !== previous.builtinPromptVersion) {
        throw new TypeError('Shared built-in prompt version must be changed through App settings')
      }
      if ('agentVersionDefaults' in next && !isDeepStrictEqual(next.agentVersionDefaults, previous.agentVersionDefaults)) {
        throw new TypeError('Shared Agent versions must be changed through App settings')
      }
      if (!isDeepStrictEqual(next.network, previous.network)) {
        throw new TypeError('Shared proxy settings must be changed through App settings')
      }
      if (record(next.agent) && next.agent.workspace !== undefined && next.agent.workspace !== this.scope.home) {
        throw new TypeError('Project Home cannot be changed through configuration')
      }
      const { providers: _providers, network: _network, agentVersionDefaults: _versions, builtinPromptVersion: _prompt, ...owned } = next
      if (record(owned.tools)) {
        const previousTools = record(previous.tools) ? previous.tools : {}
        const redactedTools = redactConfig(previousTools) as Raw
        for (const field of WEB_SEARCH_FIELDS) {
          if (field in owned.tools && !isDeepStrictEqual(owned.tools[field], previousTools[field])
            && !isDeepStrictEqual(owned.tools[field], redactedTools[field])) {
            throw new TypeError('Shared web search settings must be changed through App settings')
          }
        }
        owned.tools = withoutWebSearchConfig(owned.tools)
      }
      if (record(owned.agent) && record(previous.agent)) {
        const agent = { ...owned.agent }
        if ('compactV2' in agent && agent.compactV2 !== previous.agent.compactV2) {
          throw new TypeError('Shared Compact v2 setting must be changed through App settings')
        }
        delete agent.compactV2
        for (const key of MODEL_DEFAULT_FIELDS) {
          if (!(key in this.#ownedAgent) && isDeepStrictEqual(agent[key], previous.agent[key])) delete agent[key]
        }
        owned.agent = modelPatch ? patchModelDefaults(agent, modelPatch) : agent
      }
      withProjectLearning(ConfigSchema.parse(owned), owned)
      if (record(owned.channels) && record(previous.channels)) {
        const channels = { ...owned.channels }
        const saved = record(persisted.channels) ? persisted.channels : {}
        for (const id of ['qq', 'discord', 'feishu']) {
          if (id in channels && !isDeepStrictEqual(channels[id], previous.channels[id]) &&
            !isDeepStrictEqual(channels[id], redactConfig(previous.channels[id]))) {
            throw new TypeError('Bot configuration must be changed through project bot settings')
          }
          if (id in saved) channels[id] = saved[id]
          else delete channels[id]
        }
        owned.channels = channels
      }
      return owned
    }, signal)
    return this.current()
  }
}
