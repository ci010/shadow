/**
 * Self-contained ESM worker script executed in a dedicated Node child process
 * (locally via `process.execPath` with `ELECTRON_RUN_AS_NODE=1` on macOS/Linux,
 * or inside WSL2 via `wsl.exe ... node --input-type=module -e <script>` on Windows).
 *
 * The worker:
 * 1. Imports `@layerfs/node` from `LAYERFS_WORKER_MODULE` (absolute file path or
 *    `file://` URL).
 * 2. Creates a single client bound to `LAYERFS_ROOT` via `mod.client({ root })`
 *    (falling back to `LayerFS.open({ root })` for test fixtures).
 * 3. Multiplexes concurrent NDJSON-RPC calls over stdin/stdout, forwarding
 *    `on_progress` events in real time so callers can observe `exec` IDs and
 *    dispatch `workspace.cancel(ws, { exec })` while `workspace.exec` is running.
 * 4. Runs `mod.close()` / `client.close()` on `{ type: 'close' }` or stdin EOF
 *    before exiting.
 */
export const LAYERFS_WORKER_SCRIPT = String.raw`
import { pathToFileURL } from 'node:url';

const BYTES_KEY = '__lfsBytesBase64';
const BIGINT_KEY = '__lfsBigInt';

function encodeWireValue(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return { [BIGINT_KEY]: value.toString() };
  if (value instanceof Uint8Array) {
    return { [BYTES_KEY]: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (Array.isArray(value)) return value.map(encodeWireValue);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      out[k] = encodeWireValue(v);
    }
    return out;
  }
  return value;
}

function decodeWireValue(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(decodeWireValue);
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === BYTES_KEY && typeof value[BYTES_KEY] === 'string') {
    return new Uint8Array(Buffer.from(value[BYTES_KEY], 'base64'));
  }
  if (keys.length === 1 && keys[0] === BIGINT_KEY && typeof value[BIGINT_KEY] === 'string') {
    return BigInt(value[BIGINT_KEY]);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = decodeWireValue(v);
  return out;
}

function serializeError(error) {
  if (!error || typeof error !== 'object') {
    return { message: typeof error === 'string' ? error : String(error) };
  }
  const reserved = new Set(['name', 'message', 'stack', 'cause', 'code', 'error', 'fix', 'attempted']);
  const fields = {};
  for (const [k, v] of Object.entries(error)) {
    if (reserved.has(k) || v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    fields[k] = v;
  }
  const code = typeof error.code === 'string'
    ? error.code
    : (typeof error.error === 'string' ? error.error : undefined);
  const out = {
    message: typeof error.message === 'string' && error.message.length > 0
      ? error.message
      : (code ? 'LayerFS error: ' + code : 'LayerFS error'),
  };
  if (typeof error.name === 'string') out.name = error.name;
  if (code) out.code = code;
  if (typeof error.fix === 'string') out.fix = error.fix;
  if (typeof error.attempted === 'boolean') out.attempted = error.attempted;
  if (Object.keys(fields).length > 0) out.fields = fields;
  return out;
}

function send(msg) {
  process.stdout.write(JSON.stringify(encodeWireValue(msg)) + '\n');
}

function resolveModuleSpecifier(spec) {
  if (!spec) throw new Error('LAYERFS_WORKER_MODULE is required');
  if (spec.startsWith('file://')) return spec;
  return pathToFileURL(spec).href;
}

let layerfs = null;
let closeFn = null;
let closing = false;
const activeControllers = new Map();

async function openClient() {
  const mod = await import(resolveModuleSpecifier(process.env.LAYERFS_WORKER_MODULE));
  const root = process.env.LAYERFS_ROOT;
  const def = mod.default;

  // Real @layerfs/node 2.x export: client({ root }) + top-level close()
  const clientFactory = typeof mod.client === 'function'
    ? mod.client
    : (typeof def?.client === 'function' ? def.client : null);
  if (clientFactory) {
    const client = root ? clientFactory({ root }) : clientFactory();
    closeFn = typeof mod.close === 'function'
      ? () => mod.close()
      : (typeof def?.close === 'function' ? () => def.close() : null);
    return client;
  }

  // Fallback for test fixtures exporting LayerFS.open({ root })
  const LayerFS = mod.LayerFS ?? def?.LayerFS ?? def;
  if (typeof LayerFS?.open === 'function') {
    const client = root ? await LayerFS.open({ root }) : await LayerFS.open();
    if (typeof client?.close === 'function') closeFn = () => client.close();
    return client;
  }
  throw new Error('Loaded @layerfs/node module does not export client() or LayerFS.open()');
}

async function handleCall(req) {
  const controller = new AbortController();
  activeControllers.set(req.id, controller);
  try {
    const familyObj = layerfs?.[req.family];
    if (!familyObj || typeof familyObj !== 'object') {
      throw Object.assign(new Error('Unknown LayerFS family: ' + req.family), { code: 'Unsupported' });
    }
    const fn = familyObj[req.method];
    if (typeof fn !== 'function') {
      throw Object.assign(new Error('Unknown LayerFS call: ' + req.family + '.' + req.method), { code: 'Unsupported' });
    }
    const callArgs = Array.isArray(req.args) ? [...req.args] : [];
    if (req.trackProgress) {
      const lastIndex = callArgs.length - 1;
      const last = lastIndex >= 0 ? callArgs[lastIndex] : undefined;
      const onProgress = (data) => {
        if (!closing) send({ id: req.id, type: 'progress', data });
      };
      if (last && typeof last === 'object' && !Array.isArray(last) && !(last instanceof Uint8Array)) {
        const nextOpts = { ...last, signal: controller.signal };
        if (req.family === 'workspace' && req.method === 'exec') {
          nextOpts.on_progress = onProgress;
        }
        callArgs[lastIndex] = nextOpts;
      } else {
        const nextOpts = { signal: controller.signal };
        if (req.family === 'workspace' && req.method === 'exec') {
          nextOpts.on_progress = onProgress;
        }
        callArgs.push(nextOpts);
      }
    }
    const result = await fn.apply(familyObj, callArgs);
    send({ id: req.id, type: 'result', data: result });
  } catch (error) {
    send({ id: req.id, type: 'error', error: serializeError(error) });
  } finally {
    activeControllers.delete(req.id);
  }
}

async function shutdown(replyId) {
  if (closing) return;
  closing = true;
  for (const controller of activeControllers.values()) {
    try { controller.abort(); } catch {}
  }
  try {
    if (closeFn) {
      await closeFn();
    } else if (layerfs && typeof layerfs.close === 'function') {
      await layerfs.close();
    }
    if (replyId !== undefined) send({ id: replyId, type: 'result', data: { closed: true } });
  } catch (error) {
    if (replyId !== undefined) send({ id: replyId, type: 'error', error: serializeError(error) });
  } finally {
    process.exit(0);
  }
}

async function main() {
  try {
    layerfs = await openClient();
    send({ type: 'ready', pid: process.pid });
  } catch (error) {
    send({ type: 'fatal', error: serializeError(error) });
    process.exit(1);
    return;
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        let req;
        try {
          req = decodeWireValue(JSON.parse(line));
        } catch (error) {
          send({ type: 'fatal', error: serializeError(error) });
          continue;
        }
        if (req.type === 'call') {
          void handleCall(req);
        } else if (req.type === 'cancel_signal') {
          const controller = activeControllers.get(req.targetId);
          if (controller) {
            try { controller.abort(); } catch {}
          }
          send({ id: req.id, type: 'result', data: { signaled: Boolean(controller) } });
        } else if (req.type === 'close') {
          void shutdown(req.id);
        }
      }
      idx = buffer.indexOf('\n');
    }
  });
  process.stdin.on('end', () => {
    void shutdown();
  });
}

void main();
`
