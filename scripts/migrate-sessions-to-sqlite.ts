import { createHash } from 'node:crypto'
import { createReadStream, type BigIntStats } from 'node:fs'
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { DEFAULT_PROJECT_ID, isProjectId, projectPaths } from '../src/projects/contracts.ts'
import { appDataPaths, projectStoragePath } from '../src/utils/data-paths.ts'
import { SESSION_SCHEMA_VERSION } from '../src/sessions/sqlite-log.ts'
import { convertSessionDirectory } from './session-sqlite-conversion.ts'

const usage = `Usage: node --import tsx scripts/migrate-sessions-to-sqlite.ts [--home <Main data directory> | --sessions-dir <one sessions directory>] [--write --out <new external directory>]
Default: read-only preflight of ~/.shadow/projects.json. Stop Shadow and ALL writers and wait at least two minutes first.
Converted sessions.db files use schema ${SESSION_SCHEMA_VERSION}. skipped-sqlite means the existing database was not opened or version-checked.
--write confirms offline operation. Only deploy manually after checking manifest.json; never reuse partial output.`

function options(args: string[]) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    home: { type: 'string' }, 'sessions-dir': { type: 'string' }, write: { type: 'boolean' }, out: { type: 'string' },
  } })
  const single = values['sessions-dir']
  if (tokens.length !== Object.keys(values).length || Object.values(values).some(v => typeof v === 'string' && !v.trim()) ||
    (values.home && single) || !!values.write !== !!values.out) throw new Error(usage)
  return {
    single: !!single,
    source: resolve(single ?? values.home ?? join(homedir(), '.shadow')),
    out: values.out && resolve(values.out),
  }
}

async function inspect(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

function identity(stat: BigIntStats) { return `${stat.dev}:${stat.ino}` }

// Walk from the root, including missing Project paths. Don't traverse a linked ancestor.
async function directory(path: string, forbidden?: string): Promise<BigIntStats | undefined> {
  const parent = dirname(path)
  if (parent !== path && !await directory(parent, forbidden)) return
  const stat = await inspect(path)
  if (!stat) return
  if (!stat.isDirectory()) throw new Error(`Expected a directory, not a link or file: ${path}`)
  if (identity(stat) === forbidden) throw new Error('Output must be outside the source and Main data directory')
  return stat
}

async function requireDirectory(path: string, forbidden?: string) {
  const stat = await directory(path, forbidden)
  if (!stat) throw new Error(`Directory not found: ${path}`)
  return identity(stat)
}

async function requireFile(path: string) {
  const stat = await inspect(path)
  if (!stat?.isFile() || stat.nlink !== 1n) throw new Error(`Expected a regular file without links: ${path}`)
  return stat
}

async function assertOffline(source: string) {
  for (const suffix of ['.channel-migration.lock', '.channel-startup-install.lock']) {
    if (await inspect(source + suffix)) throw new Error(`Session migration lock present: ${source + suffix}`)
  }
  // Main writes this once a minute, not an exclusive lock. Stopping writers is still mandatory.
  const pulse = await inspect(join(dirname(source), 'HEARTBEAT.pulse'))
  if (pulse && (!pulse.isFile() || Date.now() - Number(pulse.mtimeMs) < 120_000)) {
    throw new Error(`Recent or invalid Shadow heartbeat near ${source}; stop all writers and wait at least two minutes`)
  }
}

// Read only the catalog fields needed for discovery. ProjectCatalog.init can create missing files.
async function catalog(home: string) {
  const path = appDataPaths(home).catalog
  await requireFile(path)
  const raw = await readFile(path)
  let data
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) }
  catch { throw new Error('Cannot parse projects.json') }
  if (data?.version !== 2 || !Array.isArray(data.projects) || (data.deletingProjects !== undefined &&
    (!Array.isArray(data.deletingProjects) || data.deletingProjects.length))) throw new Error('Invalid projects.json v2 or pending Project deletion')
  const ids = new Set<string>()
  for (const project of data.projects) {
    if (!isProjectId(project?.id) || ids.has(project.id)) throw new Error('Invalid or duplicate Project ID in projects.json')
    ids.add(project.id)
  }
  if (!ids.has(DEFAULT_PROJECT_ID)) throw new Error('Default Project missing from projects.json')
  return { ids: [...ids], catalogSha256: createHash('sha256').update(raw).digest('hex') }
}

const auxiliaries = new Set(['.fresh-automation-v1-jsonl', '.fresh-automation-v1-sqlite', '.conversation-archive-v1'])

// Include names, identities and metadata so replacing a file with equal bytes also invalidates a run.
async function fingerprint(root: string, content: boolean) {
  const hash = createHash('sha256')
  async function visit(name: string) {
    const path = join(root, name)
    const stat = await inspect(path)
    if (!stat) throw new Error(`Session storage changed: ${path}`)
    hash.update(JSON.stringify([name, identity(stat), String(stat.size), String(stat.mtimeNs), String(stat.ctimeNs)]))
    if (stat.isDirectory()) {
      const entries = await readdir(path)
      if (name && !auxiliaries.has(name) && entries.length) throw new Error(`Unknown nonempty directory: ${path}`)
      for (const entry of entries.sort()) await visit(join(name, entry))
    } else if (stat.isFile() && stat.nlink === 1n) {
      if (content) for await (const chunk of createReadStream(path)) hash.update(chunk)
    } else throw new Error(`Unsupported entry or link: ${path}`)
  }
  await visit('')
  return hash.digest('hex')
}

async function discover({ source, single }: ReturnType<typeof options>) {
  const root = await requireDirectory(source)
  const { ids, catalogSha256 } = single ? { ids: [null], catalogSha256: undefined } : await catalog(source)
  const projects = []
  const seen = new Set<string>()
  for (const projectId of ids) {
    const path = projectId === null ? source : projectStoragePath(projectPaths(source, projectId).home, '.sessions')
    const stat = await directory(path)
    const project = { projectId, source: path }
    await assertOffline(path)
    if (!stat) {
      if (single) throw new Error('Session storage disappeared')
      projects.push({ ...project, status: 'skipped-missing' as const })
      continue
    }
    if (seen.has(identity(stat))) throw new Error(`Duplicate Project session directory: ${path}`)
    seen.add(identity(stat))
    const entries = await readdir(path)
    if (entries.includes('sessions.db')) {
      if (single || entries.some(name => /\.jsonl?$/i.test(name) || name === '.fresh-automation-v1-jsonl')) {
        throw new Error(`Existing SQLite or mixed session storage: ${path}`)
      }
      await requireFile(join(path, 'sessions.db'))
      projects.push({ ...project, status: 'skipped-sqlite' as const, snapshot: await fingerprint(path, false) })
    } else {
      projects.push({ ...project, status: 'jsonl' as const, snapshot: await fingerprint(path, true) })
    }
  }
  return { root, catalogSha256, projects }
}

async function prepareOutput(out: string, source: string, single: boolean) {
  let protectedRoot = source
  if (single && basename(source).toLowerCase() === 'sessions' && basename(dirname(source)).toLowerCase() === 'state') {
    const projects = dirname(dirname(dirname(source)))
    if (basename(projects).toLowerCase() === 'projects') protectedRoot = dirname(projects)
  }
  await requireDirectory(dirname(out), await requireDirectory(protectedRoot))
  await mkdir(out, { mode: 0o700 }) // Exclusive reservation; even an empty existing directory is refused.
  if (!single) await mkdir(appDataPaths(out).projects, { mode: 0o700 })
  return requireDirectory(out)
}

async function destinationFor(out: string, projectId: string | null) {
  if (projectId === null) return join(out, 'sessions')
  const { home } = projectPaths(out, projectId)
  const destination = projectStoragePath(home, '.sessions')
  await requireDirectory(dirname(home))
  await mkdir(home, { mode: 0o700 })
  await mkdir(dirname(destination), { mode: 0o700 })
  return destination
}

// JSON parse errors, schema violations and SQLite exceptions may contain raw history.
// Only forward known categories, never the exception text or its stack.
function conversionFailure(source: string, error: unknown) {
  const message = error instanceof Error ? error.message : ''
  const category = ['Nonempty WAL', 'Malformed JSON', 'Empty or torn session log', 'Unsupported or mixed session store entry',
    'Session project mismatch', 'Missing physical segment', 'Incomplete or pending cold archive', 'Source changed', 'SQLite integrity check failed',
    'ENOSPC', 'EACCES', 'EEXIST', 'ENOENT'].find(reason => message.startsWith(reason))
  return new Error(`Session conversion failed for ${source}${category ? ` (${category})` : ''}`, { cause: error })
}

export async function migrateSessions(args: string[], convert = convertSessionDirectory) {
  const plan = options(args)
  const { source, single, out } = plan
  const before = await discover(plan)
  const reservation = out && await prepareOutput(out, source, single)
  const projects = []
  const verified = new Map<string, string>()
  for (const project of before.projects) {
    if (project.status !== 'jsonl') { projects.push(project); continue }
    await assertOffline(project.source)
    if (out && await requireDirectory(out) !== reservation) throw new Error('Output directory was replaced')
    const destination = out ? await destinationFor(out, project.projectId) : undefined
    let stats
    try { stats = await convert(project.source, destination, project.projectId ?? undefined) }
    catch (error) { throw conversionFailure(project.source, error) }
    if (destination) {
      await requireDirectory(destination)
      if (!(await requireFile(join(destination, 'sessions.db'))).size) throw new Error('Empty SQLite output')
      verified.set(destination, await fingerprint(destination, false))
    }
    projects.push(destination
      ? { ...project, status: 'converted', destination, sessionsDbUserVersion: SESSION_SCHEMA_VERSION, stats }
      : { ...project, status: 'checked', stats })
  }
  if (!isDeepStrictEqual(before, await discover(plan))) throw new Error('Source changed during migration; stop all writers')
  for (const [path, snapshot] of verified) {
    await requireDirectory(path)
    if (snapshot !== await fingerprint(path, false)) throw new Error(`Verified output changed: ${path}`)
  }
  for (const project of before.projects) await assertOffline(project.source)
  const report = { version: 1, mode: out ? 'write' : 'preflight', catalogSha256: before.catalogSha256, projects }
  if (out) {
    if (await requireDirectory(out) !== reservation) throw new Error('Output directory was replaced')
    const pending = join(out, '.manifest.pending'), manifest = join(out, 'manifest.json')
    await writeFile(pending, JSON.stringify(report, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    if (await inspect(manifest)) throw new Error('Manifest already exists')
    await rename(pending, manifest)
  }
  return report
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length === 1 && args[0] === '--help') console.log(usage)
  else {
    console.error('Offline only: stop Shadow and ALL writers first. Do not deploy any output without a complete manifest.json.')
    try { console.log(JSON.stringify(await migrateSessions(args), null, 2)) }
    catch (error) {
      console.error(error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Invalid session data or migration failure')
      process.exitCode = 1
    }
  }
}
