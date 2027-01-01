import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { references } from './check-architecture.ts'

const repository = resolve(import.meta.dirname, '..')
const key = (root: string, file: string) => relative(root, file).split(sep).join('/')
const shared = (file: string) => file.startsWith('src/') || file.startsWith('desktop/src/')
const hostTypes = /(?:^|\/)node_modules\/(?:@types\/node|electron)\//

// Ask the real compilers: this includes SFC scripts, type queries, re-exports and
// files pulled in through the target's include globs even without an import.
function inventory(root: string, target: 'app' | 'desktop') {
  const cwd = resolve(root, target)
  const compiler = createRequire(resolve(cwd, 'package.json')).resolve(
    target === 'app' ? 'vue-tsc/bin/vue-tsc.js' : 'typescript/bin/tsc')
  const output = execFileSync(process.execPath, [compiler, '--noEmit', '--listFilesOnly', '-p', 'tsconfig.json'],
    { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const files = output.split(/\r?\n/).filter(Boolean).map(file => key(root, resolve(cwd, file)))
  if (!files.some(file => file.startsWith(`${target}/src/`) && file.endsWith(target === 'app' ? '.vue' : '.ts'))) {
    throw new Error(`Empty ${target} compiler inventory`)
  }
  return files
}

/** Compile the shared surface in isolation. No Node globals, Electron or application ambient declarations. */
export function checkNeutralModules(root: string, names: string[]) {
  const program = ts.createProgram(names.map(name => resolve(root, name)), {
    target: ts.ScriptTarget.ES2024, lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [], strict: true, skipLibCheck: true, noEmit: true, allowImportingTsExtensions: true,
    verbatimModuleSyntax: true, noUncheckedSideEffectImports: true,
  })
  const files: string[] = [], violations = new Set<string>()
  for (const source of program.getSourceFiles()) {
    const name = key(root, source.fileName)
    if (hostTypes.test(name)) violations.add('Shared contracts pulled in Node or Electron types')
    if (program.isSourceFileDefaultLibrary(source) || program.isSourceFileFromExternalLibrary(source)) continue
    files.push(name)
    if (!shared(name)) violations.add(`Shared code depends on another build target: ${name}`)
    for (const target of references(source)) {
      // Keep third-party dependencies explicit. Relative edges are followed by TypeScript.
      if (!target.startsWith('.') && target !== 'zod' && target !== 'diff') violations.add(`Non-neutral import: ${name} -> ${target}`)
    }
  }
  for (const d of ts.getPreEmitDiagnostics(program)) {
    const file = d.file ? key(root, d.file.fileName) : 'compiler'
    violations.add(`${file} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`)
  }
  return { files: files.sort(), violations: [...violations].sort() }
}

export function checkBuildBoundaries(root = repository) {
  const renderer = inventory(root, 'app'), desktop = inventory(root, 'desktop')
  const rendererSrc = renderer.filter(file => file.startsWith('src/'))
  const rendererDesktop = renderer.filter(file => file.startsWith('desktop/src/'))
  const desktopSrc = desktop.filter(file => file.startsWith('src/'))
  // Vite itself runs on Node. Its imports of the shared proxy protocol are
  // build-only requirements, not modules executed by the renderer.
  const config = resolve(root, 'app/vite.config.ts')
  const vite = ts.createSourceFile(config, readFileSync(config, 'utf8'), ts.ScriptTarget.Latest)
  const buildInputs = [...references(vite)].filter(id => id.startsWith('.'))
    .map(id => key(root, resolve(root, 'app', id))).filter(shared)
  const neutral = checkNeutralModules(root, [...new Set([...rendererSrc, ...rendererDesktop, ...desktopSrc, ...buildInputs])])
  const violations = [...neutral.violations]
  if (renderer.some(file => hostTypes.test(file))) violations.push('Vue compilation includes Node or Electron declarations')
  for (const file of desktop) if (file.startsWith('app/src/')) violations.push(`Desktop depends on renderer: ${file}`)
  return { renderer: { src: rendererSrc.length, desktop: rendererDesktop.length }, desktop: { src: desktopSrc.length },
    buildInputs, files: neutral.files, violations }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { files: { type: 'boolean' } } })
  const { files, ...report } = checkBuildBoundaries()
  console.log(JSON.stringify({ ...report, checked: files.length, files: values.files ? files : undefined }, null, 2))
  if (report.violations.length) process.exitCode = 1
}
