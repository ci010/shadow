import assert from 'node:assert/strict'
import test from 'node:test'
import { backendStartupError, BackendStartupDiagnostics, type BackendStartupTiming } from './backend-startup-diagnostics.js'

const marker = (fields: Record<string, unknown> = {}) => '[startup] ' + JSON.stringify({
  version: 1, component: 'project', projectId: 'synthetic-private-project',
  phase: 'sessions', status: 'completed', elapsedMs: 900, durationMs: 350, ...fields,
}) + '\n'

test('startup errors retain diagnostic codes and source frames without sensitive messages or absolute paths', () => {
  const error = backendStartupError(`Error [ERR_MODULE_NOT_FOUND]: Cannot find private-secret at C:\\Users\\private-user
    at load (C:\\Users\\private-user\\Shadow\\resources\\backend\\dist\\src\\runtime\\main\\start.js:42:7)
    at resolve (node:internal/modules/esm/resolve:123:4)
    at privateFunction (C:\\private\\secret.js:4:2)
{ token: 'private-token' }`)
  assert.deepEqual(error, {
    name: 'Error', code: 'ERR_MODULE_NOT_FOUND',
    frames: ['dist/src/runtime/main/start.js:42:7', 'node:internal/modules/esm/resolve:123:4'],
  })
  assert.doesNotMatch(JSON.stringify(error), /private|secret|token|Users/)
  assert.equal(backendStartupError('provider-key=secret\n'), undefined)
})

test('channel, agent and session startup substages retain timings without exposing project identity', () => {
  const phases = [
    'process-ledger', 'user-actions', 'layerfs-contracts', 'knowledge-init', 'temp-cleanup', 'heartbeat',
    'channels-init', 'bot-discovery', 'bot-wakes',
    'agent-mcp', 'agent-skills', 'agent-types', 'agent-watchers', 'agent-sessions',
    'session-load', 'session-migrate', 'session-lineage', 'session-task-history', 'session-reports', 'session-recovery',
  ]
  const entries: BackendStartupTiming[] = []
  const parser = new BackendStartupDiagnostics(entry => entries.push(entry))
  for (const phase of phases) parser.push('stdout', marker({ phase }))
  assert.deepEqual(entries.map(entry => entry.phase), phases)
  assert.ok(entries.every(entry => entry.durationMs === 350 && entry.projectOrdinal === 1))
  assert.doesNotMatch(JSON.stringify(entries), /private|projectId/)
})

test('backend timing markers survive chunk boundaries and redact project identities with stable ordinals', () => {
  const entries: BackendStartupTiming[] = []
  const parser = new BackendStartupDiagnostics(entry => entries.push(entry))
  const first = marker()
  parser.push('stdout', first.slice(0, 5))
  parser.push('stderr', marker({ projectId: 'another-private-project' }))
  parser.push('stdout', first.slice(5, 32))
  parser.push('stdout', first.slice(32).replace(/\n$/, '\r\n'))
  parser.push('stdout', marker({ phase: 'ready', durationMs: undefined }))
  assert.deepEqual(entries.map(entry => entry.projectOrdinal), [1, 2, 2])
  assert.deepEqual(entries[1], {
    version: 1, component: 'project', phase: 'sessions', status: 'completed',
    elapsedMs: 900, durationMs: 350, projectOrdinal: 2,
  })
  assert.doesNotMatch(JSON.stringify(entries), /private|projectId/)
})

test('backend diagnostics reject raw, unknown and malformed fields, phases and durations', () => {
  const entries: BackendStartupTiming[] = []
  const parser = new BackendStartupDiagnostics(entry => entries.push(entry))
  parser.push('stdout', 'provider-key=private\n[other] {"private":"secret"}\n[startup] invalid-json\n')
  for (const fields of [
    { token: 'private-key' }, { phase: 'private-phase' }, { status: 'private-status' },
    { component: 'private-component' }, { elapsedMs: -1 }, { elapsedMs: Infinity },
    { durationMs: 0.5 }, { version: 2 }, { projectId: 42 },
    { projectId: 'x'.repeat(201) }, { component: 'host' },
    { projectOrdinal: 1 },
  ]) parser.push('stdout', marker(fields))
  assert.equal(entries.length, 0)
  parser.push('stdout', marker({ component: 'host', projectId: undefined, phase: 'projects' }))
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.projectOrdinal, undefined)
})

test('backend parsing drops oversized lines without capturing their tail and caps record volume', () => {
  const entries: BackendStartupTiming[] = []
  const parser = new BackendStartupDiagnostics(entry => entries.push(entry))
  parser.push('stdout', 'x'.repeat(2500))
  parser.push('stdout', marker())
  assert.equal(entries.length, 0)
  parser.push('stdout', marker().repeat(700))
  parser.push('stderr', marker().repeat(700))
  assert.equal(entries.length, 512)
})

test('backend diagnostics bound the project identity map', () => {
  const entries: BackendStartupTiming[] = []
  const parser = new BackendStartupDiagnostics(entry => entries.push(entry))
  for (let i = 0; i < 200; i++) parser.push('stdout', marker({ projectId: `project-${i}` }))
  assert.equal(entries.length, 128)
  assert.equal(entries.at(-1)?.projectOrdinal, 128)
})

test('storage validation markers allow only fixed classifications with bounded framing', () => {
  const failures: unknown[] = []
  const parser = new BackendStartupDiagnostics(() => assert.fail('not a timing'), entry => failures.push(entry))
  const marker = (stage = 'ownership', source = 'sqlite', error = 'SQLITE_CORRUPT') =>
    `[projects] session_storage_validation_failed stage=${stage} source=${source} error=${error}\n`
  for (const [stage, source] of [['cron', 'cron'], ['sessions', 'sessions'], ['jsonl', 'jsonl'], ['sqlite', 'sqlite'], ['ownership', 'sqlite'], ['reserve', 'catalog']]) {
    parser.push('stderr', marker(stage, source))
  }
  assert.equal(failures.length, 6)
  for (const line of [marker('private'), marker('cron', 'private'), marker('cron', 'cron', 'private'), marker().trimEnd() + ' message=private\n', marker().replace('error=', 'path='), marker().replace('\n', '\nprivate\n')]) {
    parser.push('stdout', line)
  }
  assert.equal(failures.length, 7, 'only the intact marker followed by a separate private line is accepted')
  parser.push('stderr', 'x'.repeat(2049))
  parser.push('stderr', marker())
  assert.equal(failures.length, 7)
  parser.push('stderr', marker().repeat(600))
  assert.equal(failures.length, 512)
  assert.doesNotMatch(JSON.stringify(failures), /private|message|path/)
})
