import { ToolNoEffectError, ToolOutcomeUnknownError, isCompletedToolFailure, requireToolText } from './tool.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExecutionContext } from './context.ts'
import type { ProcessManager } from '../execution/processes/manager.ts'
import type { BackgroundTaskManager } from '../agent/background-task.ts'
import type { Executor } from '../execution/executor.ts'
import type { ExecutionRequestV2 } from '../execution/contracts.ts'
import { ExecTool } from './shell.ts'
import { CommandHandlerManager } from './shell-commands/command-handler.ts'
import { SessionTools, Tools } from './registry.ts'
import { executeRemoteShell } from '../execution/remote-shell-client.ts'
import { withTempWorkspace } from '../testing/workspace.ts'
import { ReadTool } from './read.ts'
import { readFile } from 'node:fs/promises'
import { sessionOutputDirectory } from '../utils/output-spill.ts'
import { join } from 'node:path'

function fixture(nodeOnly = false) {
  const requests: ExecutionRequestV2[] = []
  const executor: Executor = {
    async *execute(request) {
      requests.push(request)
      yield {
        version: 1, jobId: request.jobId, sequence: 0, timestamp: new Date().toISOString(),
        type: 'completed',
        receipt: { version: 1, jobId: request.jobId, nodeId: request.nodeId, state: 'completed', exitCode: 0, finishedAt: new Date().toISOString() },
      }
    },
    getStatus: async () => null,
    cancel: async () => { throw new Error('not expected') },
  }
  const tool = new ExecTool(
    process.cwd(), 120_000, new CommandHandlerManager(),
    { spawn: () => assert.fail('Must not spawn on Main') } as unknown as ProcessManager,
    'sh', { runPromiseTask: () => assert.fail('No remote background task') } as unknown as BackgroundTaskManager,
    { startProcess: async () => assert.fail('Must not invoke Main executor') },
    nodeOnly,
  )
  const context = {
    sessionId: 'session', messageId: 'turn', cwd: 'C:\\Main\\never-resolve',
    defaultExecShell: 'powershell',
    signal: new AbortController().signal,
    remoteWorkdir: { nodeId: 'child', workdirId: 'opaque', executor },
  } as unknown as ExecutionContext
  return { tool, context, requests }
}

test('JavaScript-only exec rejects OS shells and the removed Node entry without dispatch', async () => {
  const { tool, context, requests } = fixture(true)
  for (const shell of ['node', 'powershell']) {
    await assert.rejects(tool.execute({ script: 'must not run', shell }, context),
      error => error instanceof ToolNoEffectError && /Invalid `shell`|Only shell=javascript/.test(error.message))
  }
  assert.equal(requests.length, 0)
})

test('ExecTool remote path uses resolved workspace without cwd and does not inherit Main shell or environment', async () => {
  const { tool, context, requests } = fixture()
  const previous = process.env.SHADOW_SAFEGIT_PATH
  try {
    process.env.SHADOW_SAFEGIT_PATH = 'C:\\Main\\safegit.exe'
    assert.equal(await tool.execute({ script: 'pwd', args: ['one'] }, context), '(no output, exit code 0)')
  } finally {
    if (previous === undefined) delete process.env.SHADOW_SAFEGIT_PATH
    else process.env.SHADOW_SAFEGIT_PATH = previous
  }
  assert.equal(requests[0]?.operation, 'workdir.process.execute-once')
  assert.equal(requests[0]?.nodeId, 'child'); assert.equal(requests[0]?.workdirId, 'opaque')
  assert.deepEqual(requests[0]?.args, { script: 'pwd', args: ['one'], lifetime: 'until-exit' })
  assert.equal(requests[0]?.turnId, 'turn')
  assert(!JSON.stringify(requests).includes('SHADOW_SESSION_DATA_DIR'))
  assert(!JSON.stringify(requests).includes('C:\\Main'))
})

test('ExecTool remote rejects unsupported execution modes and malformed inputs before dispatch', async () => {
  const { tool, context, requests } = fixture()
  for (const args of [
    { script: 'echo no', timeout_ms: -1 },
    { script: 'echo no', timeout_ms: '1' }, { script: 'echo no', timeout_ms: Infinity },
    { script: 'echo no', timeout_ms: 0.5 },
    { script: 'echo no', args: [7] },
  ]) assert.match(requireToolText(await tool.execute(args, context)), /^Error:/)
  await assert.rejects(tool.execute({ script: 'echo no', cwd: 'nested' }, context), ToolNoEffectError)
  await assert.rejects(tool.execute({ script: 'echo no', cwd: '/display/path' }, context), ToolNoEffectError)
  await assert.rejects(tool.execute({ script: 'echo no', shell: 'invalid' }, context), ToolNoEffectError)
  await assert.rejects(tool.execute({ shell: 'sh' }, context), ToolNoEffectError)
  const tools = new Tools(process.cwd())
  tools.register(tool)
  const sessionTools = new SessionTools(tools, process.cwd())
  sessionTools.setExecutionScope('call', [])
  assert.equal(requests.length, 0)
  assert.equal(requireToolText(await tool.execute({ script: 'echo no' }, { ...context, tools: sessionTools })), '(no output, exit code 0)')
  assert.equal((requests[0].args as { lifetime?: string }).lifetime, undefined)
})

test('remote helper never treats a missing or nonzero terminal receipt as success', async () => {
  const { context } = fixture()
  const executor: Executor = {
    ...context.remoteWorkdir!.executor,
    async *execute(request) {
      yield { version: 1, jobId: request.jobId, sequence: 0, timestamp: new Date().toISOString(), type: 'stdout', chunk: 'misleading output' }
    },
  }
  const target = { ...context.remoteWorkdir!, executor, sessionId: 'session', turnId: 'turn', signal: context.signal }
  await assert.rejects(executeRemoteShell(target, { script: 'echo no' }, 1000), ToolOutcomeUnknownError)
  for (const receipt of [
    { exitCode: 7 }, { jobId: 'wrong-job' }, { nodeId: 'wrong-child' }, { state: 'failed' as const },
  ]) {
    executor.execute = async function* (request) {
      yield {
        version: 1, jobId: request.jobId, sequence: 0, timestamp: new Date().toISOString(), type: 'completed',
        receipt: { version: 1, jobId: request.jobId, nodeId: request.nodeId, state: 'completed', exitCode: 0, finishedAt: new Date().toISOString(), ...receipt },
      }
    }
    if ('exitCode' in receipt) assert.match(await executeRemoteShell(target, { script: 'echo no' }, 1000), /^Error:/)
    else await assert.rejects(executeRemoteShell(target, { script: 'echo no' }, 1000), ToolOutcomeUnknownError)
  }
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => executeRemoteShell({ ...target, signal: controller.signal }, { script: 'echo no' }, 1000), { name: 'AbortError' })
})

test('real Tools and SessionTools dispatch remote exec in session/task modes and bounded foreground call mode', async () => {
  const { tool, context, requests } = fixture()
  const registry = new Tools(process.cwd())
  registry.register(tool)
  assert.equal(await registry.execute('exec', { script: 'pwd', timeout_ms: 60000 },
    { ...context, tools: new SessionTools(registry, process.cwd()) }), '(no output, exit code 0)')
  for (const mode of ['session', 'task'] as const) {
    const tools = new SessionTools(registry, process.cwd())
    tools.setExecutionScope(mode, [])
    assert.equal(await tools.execute('exec', { script: 'pwd', timeout_ms: 60000 }, { ...context, tools }), '(no output, exit code 0)')
  }
  assert.equal(requests.length, 3)
  const tools = new SessionTools(registry, process.cwd())
  tools.setExecutionScope('call', [])
  assert.equal(requireToolText(await registry.execute('exec', { script: 'pwd', timeout_ms: 60000 }, { ...context, tools })), '(no output, exit code 0)')
  assert.equal(requireToolText(await tools.execute('exec', { script: 'pwd', timeout_ms: 60000 }, { ...context, tools })), '(no output, exit code 0)')
  assert.equal(requests.length, 5)
  assert.match(requireToolText(await tools.execute('exec', { script: 'pwd', timeout_ms: 0 }, { ...context, tools })), /background execution is forbidden/)
})

test('only correlated normal remote process failures carry completion evidence', async () => {
  for (const variant of ['normal', 'signal', 'missing', 'foreign', 'unavailable', 'wrong-event'] as const) {
    const { tool, context } = fixture()
    context.remoteWorkdir!.executor.execute = async function* (request) {
      if (variant === 'missing') return
      yield {
        version: 1, jobId: request.jobId, sequence: 0, timestamp: new Date().toISOString(), type: variant === 'wrong-event' ? 'expired' : 'failed',
        receipt: { version: 1, jobId: variant === 'foreign' ? 'other-job' : request.jobId, nodeId: request.nodeId,
          state: 'failed', exitCode: 7, finishedAt: new Date().toISOString(),
          ...(variant === 'signal' ? { signal: 'SIGTERM' } : {}),
          reason: { code: variant === 'unavailable' ? 'remote-node-unavailable' : 'process-exit', message: 'Failed', retryable: false } },
      }
    }
    if (['missing', 'foreign', 'unavailable'].includes(variant)) {
      await assert.rejects(tool.execute({ script: 'fixture' }, context), ToolOutcomeUnknownError)
      continue
    }
    const result = await tool.execute({ script: 'fixture' }, context)
    assert.match(requireToolText(result), /^Error:/)
    assert.equal(isCompletedToolFailure(result), variant === 'normal', variant)
  }
})

test('remote exec spills exact large output; the same session can read it without a Child filesystem request', async () => withTempWorkspace(async home => {
  const { tool, context, requests } = fixture()
  const output = 'x'.repeat(11_999) + '😀' + 'y'.repeat(7000)
  const executor = context.remoteWorkdir!.executor
  const original = executor.execute
  executor.execute = async function* (request, signal) {
    yield { version: 1, jobId: request.jobId, sequence: 0, timestamp: new Date().toISOString(), type: 'stdout', chunk: output }
    yield* original(request, signal)
  }
  const registry = new Tools(home)
  registry.register(tool)
  registry.register(new ReadTool(home))
  const tools = new SessionTools(registry, home)
  const ctx = { ...context, tools }
  const preview = requireToolText(await tools.execute('exec', { script: 'produce output' }, ctx))
  assert(preview.length < 12_500)
  assert.match(preview, /\[truncated: 7002 chars remaining\]/)
  const filename = /Full output saved to: v:output\/([^\n]+)/.exec(preview)?.[1]
  assert(filename)
  const path = `v:output/${filename}`
  assert.equal(await readFile(join(sessionOutputDirectory(home, ctx.sessionId), filename), 'utf8'), output)
  const page = requireToolText(await tools.execute('read', { path, flag: 'c' }, ctx))
  assert.match(page, /offset=12000 to continue/)
  assert.equal(page.slice(0, 11_999), output.slice(0, 11_999))
  assert.equal(await tools.execute('read', { path, flag: 'c', offset: 12_000 }, ctx), output.slice(11_999))
  assert.match(requireToolText(await tools.execute('read', { path: '.tmp/not-an-output.txt', flag: 'c' }, ctx)), /only for generated tool-output/)
  assert.match(requireToolText(await tools.execute('read', { path, flag: 'c' }, { ...ctx, sessionId: 'web:other' })), /^Error executing read:/)
  assert.equal(requests.length, 1)
}))

test('explicit Child selection routes exec independently of committed session cwd and rejects the removed Node entry', async () => {
  const { tool, context, requests } = fixture()
  const remoteWorkdir = context.remoteWorkdir!
  const local: ExecutionContext = { ...context, remoteWorkdir: undefined,
    async resolveToolTarget(folder, operation) {
      assert.equal(folder, 'child-folder'); assert.equal(operation, 'workdir.process.execute-once')
      return { cwd: undefined, remoteWorkdir, fileChangeTarget: { nodeId: 'child', workdirId: 'opaque' } }
    },
  }
  assert.equal(await tool.execute({ folder: 'child-folder', script: 'pwd' }, local), '(no output, exit code 0)')
  assert.equal(requests.length, 1)
  assert.equal(requests[0]?.nodeId, 'child')
  assert.deepEqual(requests[0]?.args, { script: 'pwd', lifetime: 'until-exit' })
  await assert.rejects(tool.execute({ folder: 'child-folder', shell: 'node', script: '1' }, local), /old .*node.* removed/)
  assert.equal(requests.length, 1)
  assert.equal(local.remoteWorkdir, undefined)
})

test('recovering a saved local target never falls through into a new local process', async () => {
  let attempts = 0
  const { context } = fixture()
  const tool = new ExecTool(process.cwd(), 1000, new CommandHandlerManager(), {} as ProcessManager, 'sh',
    {} as BackgroundTaskManager, { async startProcess() { attempts++; throw new Error('Must not spawn') } })
  const local: ExecutionContext = { ...context, recoveringToolCall: true, remoteWorkdir: undefined,
    async resolveStoredToolTarget(nodeId, workdirId) { return { cwd: process.cwd(), fileChangeTarget: { nodeId, workdirId } } } }
  await assert.rejects(tool.execute({ nodeId: 'local', capabilityId: 'local-project-v1:original', script: 'old command' }, local), ToolOutcomeUnknownError)
  await assert.rejects(tool.execute({ script: 'old command', shell: 'node' }, local), ToolOutcomeUnknownError)
  assert.equal(attempts, 0)
})

test('remote session default and 200000ms are wait windows, not process deadlines', async () => {
  const { tool, context, requests } = fixture()
  for (const timeout_ms of [undefined, 200000]) {
    assert.equal(await tool.execute({ script: 'pwd', timeout_ms }, context), '(no output, exit code 0)')
    const request = requests.at(-1)!
    assert.equal(Date.parse(request.deadlineAt) - Date.parse(request.createdAt), 120000)
    assert.equal((request.args as { lifetime: string }).lifetime, 'until-exit')
  }
})
