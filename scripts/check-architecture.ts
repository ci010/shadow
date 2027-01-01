import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repository = fileURLToPath(new URL('../', import.meta.url))
const manager = 'src/sessions/session-manager.ts'
const ports = 'src/sessions/ports.ts'
const sessionComponents = new Set(['session-catalog', 'session-history', 'follow-up-scheduler', 'work-inbox-coordinator', 'task-coordinator', 'base-session', 'inference-receipt']
  .map(name => `src/sessions/${name}.ts`))
const composition = 'src/runtime/main/project-runtime.ts'

// Dependency pairs, not import statements. Keep source-only dependencies visible
// to the layer checks, but detect executable cycles on emitted JavaScript only.
export type Graph = Map<string, Set<string>>

export function references(source: ts.SourceFile, normalize: (specifier: string) => string = value => value) {
  const result = new Set<string>()
  function add(value?: ts.Node) {
    if (value && ts.isStringLiteralLike(value)) result.add(normalize(value.text))
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier)
    else if (ts.isExternalModuleReference(node)) add(node.expression)
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal)
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === 'require')) add(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(source)
  return result
}

function cycles(graph: Graph): string[] {
  const path: string[] = []
  const visiting = new Set<string>(), done = new Set<string>()
  const errors: string[] = []
  function visit(file: string) {
    if (done.has(file)) return
    if (visiting.has(file)) {
      errors.push(`Runtime cycle: ${[...path.slice(path.indexOf(file)), file].join(' -> ')}`)
      return
    }
    visiting.add(file)
    path.push(file)
    for (const target of graph.get(file)!) if (graph.has(target)) visit(target)
    path.pop()
    visiting.delete(file)
    done.add(file)
  }
  for (const file of graph.keys()) visit(file)
  return errors
}

/** Check direct imports. No backend code is loaded or executed by this audit. */
export function checkBoundaries(source: Graph, runtime: Graph): string[] {
  const errors = cycles(runtime)
  for (const [file, targets] of source) {
    for (const target of targets) {
      const edge = `${file} -> ${target}`
      if (/^(?:vue|electron|@vue|app\/src|desktop\/src)(?:\/|$)/.test(target)) errors.push(`Backend depends on UI: ${edge}`)
      if (file.startsWith('src/execution/') && /^(?:src\/gateway|hono)(?:\/|$)/.test(target)) errors.push(`Execution depends on HTTP: ${edge}`)
      if (file.startsWith('src/tools/') && target === 'src/agent/app.ts') errors.push(`Tool depends on Agent router: ${edge}`)
      if (file.startsWith('src/runtime/main/') && target === 'src/index.ts') errors.push(`Main imports its entrypoint: ${edge}`)
      if (!file.startsWith('src/runtime/') && file !== 'src/index.ts' && target.startsWith('src/runtime/main/')) errors.push(`Domain imports Main composition: ${edge}`)
      if (file === ports && target === manager) errors.push(`Session contracts depend on their implementation: ${edge}`)
      if (file === 'src/tools/call.ts' && target === 'src/tools/subagent.ts') errors.push(`Call needs only the tool execution contract: ${edge}`)
      if (file === 'src/providers/provider.ts' && (target === 'src/tools/tool.ts' || target === 'src/agent/native-tools.ts' || target === 'src/sessions/response-context.ts')) {
        errors.push(`Use provider data contracts, not their execution or rendering adapters: ${edge}`)
      }
      if (file === 'src/sessions/session-store.ts' && ['src/sessions/team.ts', 'src/sessions/fresh-automation-state.ts', 'src/agent/context/sub-override.ts'].includes(target)) {
        errors.push(`Session records must not depend on their storage or runtime processors: ${edge}`)
      }
      if (target === 'src/tools/shell.ts' && file !== composition && !file.startsWith('src/tools/')) errors.push(`Use shell selection types, not the executable tool: ${edge}`)
      if (sessionComponents.has(file) && target === manager) errors.push(`Session component depends on its manager: ${edge}`)
    }
  }
  for (const [file, targets] of runtime) {
    if (file !== composition && targets.has(manager)) errors.push(`Use session ports instead of a runtime manager import: ${file} -> ${manager}`)
    if (file === ports && targets.size) errors.push(`Session ports must have no runtime imports: ${[...targets].join(', ')}`)
  }
  return errors.sort()
}

export function loadArchitectureGraphs(root = repository) {
  const config = ts.getParsedCommandLineOfConfigFile(resolve(root, 'tsconfig.build.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')) },
  })
  if (!config || config.errors.length) throw new Error(config?.errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n') || 'Missing build config')
  const key = (file: string) => relative(root, file).split(sep).join('/')
  const files = new Set(config.fileNames.filter(f => !f.endsWith('.d.ts') && key(f).startsWith('src/')).map(key))
  if (!files.size) throw new Error('No backend sources in build config')
  const source: Graph = new Map(), runtime: Graph = new Map()
  const normalize = (file: string) => (specifier: string) => {
    if (!specifier.startsWith('.')) return specifier
    const target = key(resolve(dirname(file), specifier)).replace(/\.js$/, '.ts')
    return [target, target + '.ts', target + '/index.ts'].find(name => files.has(name)) ?? target
  }
  const program = ts.createProgram(config.fileNames, { ...config.options, noEmit: false, rewriteRelativeImportExtensions: true,
    declaration: false, sourceMap: false, incremental: false, noCheck: true })
  for (const file of program.getSourceFiles()) {
    const name = key(file.fileName)
    if (!files.has(name)) continue
    const map = normalize(file.fileName)
    source.set(name, references(file, map))
    program.emit(file, (output, text) => {
      if (output.endsWith('.js')) runtime.set(name, references(ts.createSourceFile(output, text, ts.ScriptTarget.Latest), map))
    })
  }
  if (runtime.size !== files.size) throw new Error(`Incomplete backend graph: ${runtime.size} of ${files.size} files emitted`)
  return { source, runtime }
}

export function checkArchitecture(root = repository) {
  const { source, runtime } = loadArchitectureGraphs(root)
  const count = (graph: Graph) => {
    let edges = 0, managerImporters = 0
    for (const targets of graph.values()) {
      if (targets.has(manager)) managerImporters++
      for (const target of targets) if (graph.has(target)) edges++
    }
    return { edges, managerImporters }
  }
  return { files: runtime.size, source: count(source), runtime: count(runtime), violations: checkBoundaries(source, runtime) }
}

if (import.meta.main) {
  const report = checkArchitecture()
  console.log(JSON.stringify(report, null, 2))
  if (report.violations.length) process.exitCode = 1
}
