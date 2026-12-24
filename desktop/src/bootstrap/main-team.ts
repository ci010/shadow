import { fork } from 'node:child_process'
import { resolveRuntimePaths, type RuntimePathsInput } from '../sidecar/runtime-host.js'

export interface MainTeamSetup {
  readonly user: string
  readonly confirmation: string
}

export function createMainTeamInitializer(input: RuntimePathsInput) {
  const { executablePath, entryPath } = resolveRuntimePaths(input)
  return (home: string, team: MainTeamSetup) => new Promise<void>((resolve, reject) => {
    const child = fork(entryPath, ['--desktop-initialize-team'], {
      execPath: executablePath, execArgv: [], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], timeout: 25_000,
    })
    let committed = false
    child.once('message', value => { committed = value === 'team-initialized' })
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0 && committed) resolve()
      else reject(new Error('Could not initialize a new team'))
    })
    child.send({ home, user: team.user, confirmation: team.confirmation })
  })
}
