import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Generates a deterministic fake `@layerfs/node` ESM module on disk matching
 * the real 2.x export shape (`client({ root })` + `close()`) and call signatures
 * from upstream `api/node/src/index.d.ts`.
 */
export async function writeFakeLayerFSModule(dir: string, filename = 'fake-layerfs-node.mjs'): Promise<string> {
  const modulePath = join(dir, filename)
  const source = String.raw`
import { writeFileSync } from 'node:fs';

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.name = 'LayerFSError';
  err.code = code;
  err.error = code;
  Object.assign(err, extra);
  return err;
}

export function close() {
  if (process.env.FAKE_CLOSE_MARKER) {
    writeFileSync(process.env.FAKE_CLOSE_MARKER, 'closed', 'utf8');
  }
  return 1;
}

export function client(options = {}) {
  const root = options.root ?? process.env.LAYERFS_ROOT ?? '';
  const state = {
    root,
    envSnapshot: {
      LAYERFS_ROOT: process.env.LAYERFS_ROOT,
      LAYERFS_NATIVE: process.env.LAYERFS_NATIVE,
      LAYERFS_LOGS_TAG: process.env.LAYERFS_LOGS_TAG,
      LAYERFS_LEAKED_VAR: process.env.LAYERFS_LEAKED_VAR,
    },
    activeExecs: new Map(),
    spillFiles: new Map(),
    files: new Map([
      ['/README.md', 'hello world\nsecond line\n'],
      ['/src/app.ts', 'export const answer = 42;\nexport const greet = () => "hi";\n'],
    ]),
  };

  return {
    home: {
      async init() {
        return { home: state.root + '/home', root: state.root, layout: 4, env: state.envSnapshot };
      },
      async get() {
        return { home: state.root + '/home', root: state.root, layout: 4, env: state.envSnapshot };
      },
      async doctor() {
        return { ok: true, checks: [{ name: 'layout', ok: true }] };
      },
    },
    machine: {
      async list() {
        return { items: [{ machine: 'linux-host', platform: 'host', state: 'ready' }], next_cursor: null, has_more: false };
      },
      async get(name, opts) {
        return { machine: name, state: 'ready', ...(opts?.with ? { live: { pid: process.pid } } : {}) };
      },
      async start(name) { return { machine: name, state: 'ready' }; },
      async stop(name) { return { machine: name, state: 'stopped' }; },
      async update(name, opts) { return { ok: true, machine: name, ...opts }; },
      async images(name) { return { items: [{ name: 'debian:bookworm-slim', machine: name }], has_more: false }; },
      async load_image(name, image) { return { machine: name, image, loaded: true }; },
      async doctor(name) { return { ok: true, machine: name }; },
    },
    store: {
      async create(name, opts) { return { ok: true, store: name, machine: opts?.machine ?? 'linux-host', schema_version: 3 }; },
      async list() { return { items: [{ store: 'default', schema_version: 3 }], has_more: false }; },
      async get(name) { return { store: name, schema_version: 3 }; },
      async doctor(name) { return { ok: true, store: name }; },
      async repair_mount_holders(name) { return { store: name, repaired: 0 }; },
    },
    project: {
      async init(ref, folder, opts) { return { project: ref, folder, outcome: 'created', commit: 'aabb', root: 'ccdd', ...opts }; },
      async list(opts) { return { items: [{ project: (opts?.store ?? 'default') + '/demo', name: 'demo' }], has_more: false }; },
      async get(ref) { return { project: ref, name: ref.split('/').pop() }; },
      async export(ref, destination, opts) { return { project: ref, destination, exported: true, ...opts }; },
      async delete(ref) { return { project: ref, deleted: true }; },
      async doctor(ref) { return { ok: true, project: ref }; },
    },
    branch: {
      async list(ref, opts) {
        return { items: [{ name: 'main', commit: 'aabb' }], next_cursor: opts?.cursor ? null : 'cur-2', has_more: !opts?.cursor };
      },
      async get(ref, branch) { return { name: branch, commit: 'aabb' }; },
      async fork(ref, newBranch, from) {
        return { outcome: 'forked', commit: 'aabb', branch: newBranch, root: 'ccdd', base: 'aabb', from };
      },
      async merge(ref, branch, from, opts) {
        if (branch === 'conflict-branch' || opts?.into === 'conflict-branch') {
          throw makeError('Conflict', 'Merge conflict detected', {
            fix: 'Resolve conflicting files before retrying',
            conflicts: ['/src/app.ts'],
          });
        }
        return {
          outcome: 'merged',
          commit: 'aabbccdd',
          branch: opts?.into ?? branch,
          parent: '1122',
          second_parent: '3344',
          merge_base: '0011',
          root: 'eeff',
          units_count: null,
        };
      },
      async publish(ref, branch) {
        return {
          outcome: 'published',
          commit: '55667788',
          branch,
          source_commit: 'aabbccdd',
          base: '1122',
          root: 'eeff',
        };
      },
      async remove(ref, branch) { return { branch, removed: true }; },
    },
    commit: {
      async list(ref, branch) {
        return { items: [{ commit: 'aabb', branch, message: 'init' }], next_cursor: null, has_more: false };
      },
      async get(ref, commitId) { return { commit: commitId, root: 'eeff' }; },
      async diff(ref, targetRef, opts) {
        return { items: [{ path: opts?.path ?? '/README.md', kind: 'modified', patch: '@@ -1 +1 @@' }], has_more: false };
      },
    },
    file: {
      async stat(ref, branch, path) {
        if (path === '/missing.txt') throw makeError('NotFound', 'No such path: ' + path, { path });
        return { path, kind: 'file', size: (state.files.get(path) ?? '').length };
      },
      async list(ref, branch, path) {
        return { items: [{ name: 'README.md', path: '/README.md', kind: 'file', size: 24 }], has_more: false };
      },
      async read(ref, branch, path) {
        if (path === '/binary.png') return { binary: true, size: 1024 };
        if (path.startsWith('/err:')) {
          const code = path.slice(5);
          const attempted = code === 'Unknown' ? true : undefined;
          throw makeError(code, 'Simulated ' + code, {
            fix: 'Fix for ' + code,
            ...(attempted !== undefined ? { attempted } : {}),
            detail_tag: code,
          });
        }
        if (path === '/crash-now') {
          process.exit(42);
        }
        if (!state.files.has(path)) {
          throw makeError('NotFound', 'Path not found: ' + path, { path });
        }
        return { binary: false, text: state.files.get(path), start_line: 1, size: state.files.get(path).length };
      },
      async glob(ref, branch, pattern) {
        return { items: [...state.files.keys()], has_more: false };
      },
      async grep(ref, branch, pattern, path, opts) {
        return {
          items: [{ path: '/src/app.ts', line: 1, text: 'export const answer = 42;' }],
          has_more: false,
          echoed_opts: opts ?? null,
        };
      },
      async history(ref, branch, path) {
        return { items: [{ commit: 'aabb', message: 'initial' }], has_more: false };
      },
      async blame(ref, branch, path) {
        return [{ line: 1, commit: 'aabb', text: 'hello world' }];
      },
      async write(ref, branch, path, content) {
        if (path.startsWith('/err:')) {
          const code = path.slice(5);
          throw makeError(code, 'Mutating ' + code, {
            fix: 'Fix for ' + code,
            ...(code === 'Unknown' ? { attempted: true } : {}),
          });
        }
        if (path === '/err-attempted-busy') {
          throw makeError('Busy', 'Store busy mid-commit', { attempted: true, fix: 'Inspect store state' });
        }
        if (path === '/crash-now') {
          process.exit(43);
        }
        const text = content instanceof Uint8Array ? Buffer.from(content).toString('utf8') : String(content);
        state.files.set(path, text);
        return { outcome: 'committed', commit: 'abcd', branch, root: 'efef', bytes: text.length };
      },
      async edit(ref, branch, path, opts) {
        return { outcome: 'committed', commit: 'abcd', branch, root: 'efef', replace_all: Boolean(opts?.replace_all) };
      },
      async mkdir(ref, branch, path) { return { outcome: 'committed', commit: 'abcd', branch, root: 'efef' }; },
      async rm(ref, branch, path) { return { outcome: 'committed', commit: 'abcd', branch, root: 'efef' }; },
      async cp(ref, branch, from, to) { return { outcome: 'committed', commit: 'abcd', branch, root: 'efef' }; },
      async mv(ref, branch, from, to) { return { outcome: 'committed', commit: 'abcd', branch, root: 'efef' }; },
      async apply(ref, branch, ops) { return { outcome: 'committed', commit: 'abcd', branch, root: 'efef', count: Array.isArray(ops) ? ops.length : 1 }; },
    },
    sandbox: {
      async create(name, opts) { return { ok: true, sandbox: name, ...opts, state: 'ready' }; },
      async list() { return { items: [], has_more: false }; },
      async get(name) { return { sandbox: name, state: 'ready' }; },
      async remove(name) { return { sandbox: name, removed: true }; },
      async files(name, filePath, opts) {
        const buf = state.spillFiles.get(name + ':' + filePath);
        if (!buf) throw makeError('NotFound', 'Spill file not found: ' + filePath);
        const offset = opts?.byte_offset ?? 0;
        const length = opts?.byte_length ?? buf.length;
        const slice = buf.subarray(offset, offset + length);
        return { bytes: new Uint8Array(slice), text: slice.toString('utf8'), size: buf.length, eof: offset + slice.length >= buf.length };
      },
      async doctor(name) { return { ok: true, sandbox: name }; },
    },
    workspace: {
      async list() { return { items: [], has_more: false }; },
      async mount(ref, branch, opts) {
        state.mountedBranch = branch;
        return { workspace: 'ws-1', path: '/workspace', sandbox: opts?.sandbox ?? 'sb-1', branch };
      },
      async exec(ws, command, opts = {}) {
        const execId = 'exec-test-001';
        if (typeof opts.on_progress === 'function') {
          opts.on_progress({ phase: 'start', exec: execId });
        }
        if (command === 'spill-output') {
          const spillPath = '/tmp/stdout-spill.log';
          state.spillFiles.set('sb-1:' + spillPath, Buffer.from('0123456789ABCDEF', 'utf8'));
          return {
            exit_code: 0,
            stdout: 'inline-head',
            stderr: '',
            stdout_file: spillPath,
            stderr_file: null,
            exec: execId,
          };
        }
        if (command === 'sleep-until-cancel') {
          return await new Promise((resolve) => {
            const timer = setTimeout(() => {
              state.activeExecs.delete(execId);
              resolve({ exit_code: 0, stdout: 'completed', stderr: '', exec: execId });
            }, 10_000);
            state.activeExecs.set(execId, () => {
              clearTimeout(timer);
              state.activeExecs.delete(execId);
              resolve({ exit_code: 137, stdout: '', stderr: 'cancelled', cancelled: true, exec: execId });
            });
          });
        }
        return { exit_code: 0, stdout: 'ran:' + command, stderr: '', exec: execId };
      },
      async cancel(ws, opts) {
        const cancelFn = state.activeExecs.get(opts?.exec);
        if (cancelFn) {
          cancelFn();
          return { cancelled: true, exec: opts.exec };
        }
        return { cancelled: false, exec: opts?.exec };
      },
      async commit(ws, opts) {
        return { outcome: 'committed', commit: '9988', branch: state.mountedBranch ?? 'work', root: '7766', message: opts?.message };
      },
      async unmount(ws) {
        state.spillFiles.clear();
        return { unmounted: true, workspace: ws };
      },
      async status(ws) { return { workspace: ws, branch: 'work' }; },
      async changes(ws) { return { changes: [{ path: '/README.md', kind: 'modified' }] }; },
    },
  };
}

export default { client, close };
`
  await writeFile(modulePath, source, 'utf8')
  return modulePath
}
