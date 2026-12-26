import type { Config } from '../config/schema.ts'

type Learning = Config['learning'] & { enabled?: boolean }
const jobs = {
  'learning:reflector': ['reflector'],
  'learning:encapsulator': ['encapsulator', 'encapsulateIntervalMs'],
  'learning:soul-reflector': ['soulReflector', 'soulIntervalMs'],
} as const
function keys(id: string) {
  if (!Object.hasOwn(jobs, id)) throw new Error('Unknown learning automation')
  return jobs[id as keyof typeof jobs]
}
function intervalKey(id: string) {
  const key = keys(id)[1]
  if (!key) throw new Error('Context reflection has no schedule')
  return key
}
export function learningInterval(config: Learning, id: string): number {
  return config[intervalKey(id)]
}
export function updateLearningInterval(config: Learning, id: string, intervalMs: number): Learning {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 60_000 || intervalMs > 35791 * 60_000 || intervalMs % 60_000 !== 0) {
    throw new Error('Learning intervals must be whole minutes from 1 to 35791.')
  }
  return { ...config, [intervalKey(id)]: intervalMs }
}
export function updateLearningEnabled(config: Learning, id: string, enabled: boolean): Learning {
  const pipeline = keys(id)[0]
  // Only explicitly enabling a scheduled job converts the legacy global pause.
  // A context preference never starts learning while the master switch is off.
  const normalize = pipeline !== 'reflector' && enabled && config.enabled === false
  return { ...config, ...(normalize ? { enabled: true } : {}), pipelines: {
    ...config.pipelines,
    ...(normalize ? { reflector: false, encapsulator: false, soulReflector: false } : {}),
    [pipeline]: enabled,
  } }
}
