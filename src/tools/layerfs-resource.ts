import type { Tool, ToolResult } from './tool.ts'
import { ToolNoEffectError } from './tool.ts'
import type { LayerFSResources } from '../execution/layerfs/resource-service.ts'

const fields = {
  runtimeId: { type: 'string', description: 'Explicit current-Project LayerFS 2.x runtime ID.' },
  sourceName: {
    type: 'string',
    description: 'Optional single directory name beneath this runtime’s dedicated platform-native sourceRoot.',
  },
  sourceFolder: {
    type: 'string',
    description: 'Absolute directory path on the LayerFS runtime host to import via LayerFS 2.x project.init.',
  },
  name: { type: 'string', description: 'Human-readable resource name in this Project catalog.' },
  resourceId: { type: 'string', description: 'Immutable registered resource ID.' },
  store: { type: 'string', description: 'LayerFS 2.x Store name (defaults to "default"; forms <store>/<layerfsProject>).' },
  layerfsProject: { type: 'string', description: 'LayerFS 2.x project name in the selected Store (defaults to `name` in project_init).' },
  machine: { type: 'string', description: 'LayerFS 2.x machine name (e.g. linux-host, macos-host, docker). Defaults to the runtime installation defaultMachine.' },
  sandboxMode: { type: 'string', enum: ['sandbox', 'host'], description: 'Mount mode: "host" (default in project_init, no image required) or "sandbox" (requires immutable sha256 image).' },
  image: { type: 'string', description: 'Immutable sha256 image reference (required for sandboxMode="sandbox", optional for "host").' },
  baselineRef: { type: 'string', description: 'Immutable LayerFS 2.x commit ID verified via commit.get.' },
  source: {
    type: 'object',
    additionalProperties: false,
    required: ['repository', 'commit'],
    properties: { repository: { type: 'string' }, commit: { type: 'string' } },
  },
}

const intents: Record<string, { description: string; required: string[]; optional?: string[] }> = {
  runtime_plan: {
    description: 'Record isolated LayerFS 2.x runtime binding from approved installation artifacts; no downloads, Git or build.',
    required: ['runtimeId'],
  },
  runtime_start: {
    description: 'Start a planned LayerFS 2.x runtime or explicitly restart its confirmed normal stop from a direct authorized session in this Project.',
    required: ['runtimeId'],
  },
  runtime_recover: {
    description: 'Explicitly restore a previously ready LayerFS 2.x runtime after owner loss in this Project and same home.',
    required: ['runtimeId'],
  },
  runtime_status: {
    description: 'Inspect LayerFS 2.x runtime without starting it.',
    required: ['runtimeId'],
  },
  runtime_context: {
    description: 'Return a controlled ordinary-exec launcher for @layerfs/node using the existing runtime root (advanced escape hatch).',
    required: ['runtimeId'],
    optional: ['sourceName'],
  },
  project_init: {
    description: 'Native LayerFS 2.x onboarding: ensure Store exists, run project.init on sourceFolder, and register the immutable resource baseline in one step.',
    required: ['runtimeId', 'name', 'sourceFolder', 'source'],
    optional: ['store', 'layerfsProject', 'machine', 'sandboxMode', 'image'],
  },
  resource_register: {
    description: 'Register an already-imported LayerFS 2.x <store>/<layerfsProject> and immutable baseline commit after commit.get verification.',
    required: ['runtimeId', 'name', 'store', 'layerfsProject', 'machine', 'baselineRef', 'source'],
    optional: ['sandboxMode', 'image'],
  },
  resource_list: {
    description: 'List immutable current-Project LayerFS 2.x resource registrations.',
    required: [],
  },
  resource_inspect: {
    description: 'Inspect an exact registered LayerFS 2.x resource.',
    required: ['resourceId'],
  },
}

export function layerfsResourceContracts() {
  return Object.entries(intents).map(([intent, value]) => ({
    name: `layerfs_${intent}`,
    description: value.description,
    supportsLayerFSWorkdir: true,
    parameters: {
      type: 'object' as const,
      additionalProperties: false,
      properties: Object.fromEntries(
        [...value.required, ...(value.optional ?? [])].map((key) => [key, fields[key as keyof typeof fields]]),
      ),
      required: [...value.required],
    },
  }))
}

export function createLayerFSResourceTools(service: LayerFSResources): Tool<ToolResult>[] {
  return layerfsResourceContracts().map((contract) => ({
    ...contract,
    async execute(input, context) {
      if (context.projectId !== service.projectId || context.remoteWorkdir || context.recoveringToolCall || context.scriptInvocation) {
        throw new ToolNoEffectError('Direct current-Project invocation required; no replay/fallback.')
      }
      for (const key of Object.keys(input)) {
        if (!Object.hasOwn(contract.parameters.properties, key)) throw new ToolNoEffectError(`Unexpected ${key}.`)
      }
      for (const key of contract.parameters.required) {
        if (input[key] === undefined) throw new ToolNoEffectError(`Missing ${key}.`)
      }
      if (input.sourceName !== undefined && typeof input.sourceName !== 'string') {
        throw new ToolNoEffectError('sourceName must be a single native directory name.')
      }
      let result: unknown
      switch (contract.name) {
        case 'layerfs_runtime_plan': result = await service.runtimePlan(String(input.runtimeId), context); break
        case 'layerfs_runtime_start': result = await service.runtimeStart(String(input.runtimeId), context); break
        case 'layerfs_runtime_recover': result = await service.runtimeRecover(String(input.runtimeId), context); break
        case 'layerfs_runtime_status': result = await service.runtimeStatus(String(input.runtimeId), context.signal); break
        case 'layerfs_runtime_context': result = await service.runtimeContext(String(input.runtimeId), context, typeof input.sourceName === 'string' ? input.sourceName : undefined); break
        case 'layerfs_project_init': result = await service.projectInit(input, context); break
        case 'layerfs_resource_register': result = await service.register(input, context); break
        case 'layerfs_resource_list': result = service.catalog.list(); break
        case 'layerfs_resource_inspect': result = service.catalog.get(String(input.resourceId)); break
        default: throw new ToolNoEffectError('Unsupported resource action.')
      }
      return JSON.stringify({ ok: true, result })
    },
  }))
}
