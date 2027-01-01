import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BotDeployments, freeze, freezeDirectory, type GitRunner } from './deployments.js';

const source = { folderId: 'folder', directory: 'source' };
function fixture(t: { after: (fn: () => void) => void }, runGit?: GitRunner) {
  const root = fs.mkdtempSync(path.resolve('.deployment-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, store: new BotDeployments({ directory: root, projectId: 'project', runGit }) };
}
const missing: GitRunner = async () => { throw new Error('ENOENT'); };

test('fresh ownership metadata can be opened and reopened without rewriting it', t => {
  const root = fs.mkdtempSync(path.resolve('.deployment-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const owner = path.join(root, '.store.json');
  const original = JSON.stringify({ projectId: 'project' });
  fs.writeFileSync(owner, original, { flag: 'wx' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const store = new BotDeployments({ directory: root, projectId: 'project', runGit: missing });
    assert.deepEqual(store.list(), []);
    assert.equal(fs.readFileSync(owner, 'utf8'), original);
  }
  assert.throws(() => new BotDeployments({ directory: root, projectId: 'other' }), /ownership/);
});

test('bounded frozen deployment, optimistic confirmation, previous restore and separate data', async t => {
  const { root, store } = fixture(t, missing);
  const mutable = { 'bot.ts': 'one' }; const frozen = store.freeze(mutable); mutable['bot.ts'] = 'edited';
  assert.ok(Object.isFrozen(frozen.files));
  const first = await store.deploy({ id: 'alpha', source, ...frozen });
  assert.equal(first.mode, 'bounded'); assert.equal(store.read('alpha')?.files['bot.ts'], 'one');
  fs.writeFileSync(path.join(store.dataDirectory('alpha'), 'state'), 'retained');
  const stable = store.runtimeDirectory('alpha');
  const second = freeze({ 'bot.ts': 'two' });
  await assert.rejects(store.deploy({ id: 'alpha', source, ...second }), /changed/);
  await store.deploy({ id: 'alpha', source, ...second, expectedRevision: first.revision });
  assert.equal(store.runtimeDirectory('alpha'), stable);
  assert.equal(store.read('alpha')?.deployment.previous, first.revision);
  await store.restorePrevious('alpha');
  assert.equal(store.read('alpha')?.files['bot.ts'], 'one');
  assert.equal(fs.readFileSync(path.join(store.dataDirectory('alpha'), 'state'), 'utf8'), 'retained');
  assert.deepEqual(fs.readdirSync(path.join(root, 'alpha')).filter(n => n === 'current' || n === 'previous').sort(), ['current', 'previous']);
  assert.equal(store.list().length, 1);
});

test('hash mismatch, validation failure and mutable deployed edits are rejected', async t => {
  const { root, store } = fixture(t, missing); const first = freeze({ 'bot.ts': 'one' });
  await assert.rejects(store.deploy({ id: 'alpha', source, ...first, revision: 'bad' }), /hash/);
  await store.deploy({ id: 'alpha', source, ...first });
  const failing = new BotDeployments({ directory: root, projectId: 'project', runGit: missing, validate: () => { throw new Error('invalid source'); } });
  await assert.rejects(failing.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision }), /invalid/);
  assert.equal(store.read('alpha')?.deployment.revision, first.revision);
  fs.writeFileSync(path.join(store.runtimeDirectory('alpha'), 'bot.ts'), 'tampered');
  assert.throws(() => store.read('alpha'), /integrity/);
});

test('strict snapshots and metadata lists each read every package once per call', async t => {
  const { store } = fixture(t, missing);
  for (const id of ['alpha', 'beta']) await store.deploy({ id, source, ...freeze({ 'bot.ts': id }) });
  const read = store.read.bind(store); const calls: string[] = [];
  store.read = id => { calls.push(id); return read(id); };
  const snapshots = store.snapshots();
  assert.deepEqual(calls.sort(), ['alpha', 'beta']);
  for (const { deployment, files } of snapshots) {
    assert.ok(Object.isFrozen(files));
    assert.equal(files['bot.ts'], deployment.id);
  }
  calls.length = 0;
  assert.deepEqual(store.list(), snapshots.map(value => value.deployment));
  assert.deepEqual(calls.sort(), ['alpha', 'beta']);
});

test('snapshot publication rejects an earlier activation changed during a later read', async t => {
  const { root, store } = fixture(t, missing);
  for (const id of ['alpha', 'beta']) await store.deploy({ id, source, ...freeze({ 'bot.ts': id }) });
  const read = store.read.bind(store); const calls: string[] = [];
  store.read = id => {
    const value = read(id);
    if (calls.push(id) === 2) {
      const file = path.join(root, calls[0], 'active.json');
      const slots = JSON.parse(fs.readFileSync(file, 'utf8'));
      slots.current.generation = '11111111-1111-1111-1111-111111111111';
      fs.writeFileSync(file, JSON.stringify(slots));
    }
    return value;
  };
  assert.throws(() => store.snapshots(), /deployment changed/i);
  assert.deepEqual(calls.sort(), ['alpha', 'beta']);
});

test('a promotion starting just after read prevents publication', async t => {
  const { root, store } = fixture(t, missing);
  await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const read = store.read.bind(store);
  store.read = id => {
    const value = read(id);
    fs.writeFileSync(path.join(root, id, 'promotion.json'), '{}');
    return value;
  };
  assert.throws(() => store.snapshots(), /deployment changed during promotion/i);
});

test('strict enumeration rechecks integrity, promotion and both ownership boundaries', async t => {
  const { root, store } = fixture(t, missing);
  await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const bot = path.join(root, 'alpha'); const file = path.join(bot, 'current', 'bot.ts');
  const rejects = (pattern: RegExp) => {
    assert.throws(() => store.snapshots(), pattern);
    assert.throws(() => store.list(), pattern);
  };
  assert.equal(store.snapshots().length, 1);
  fs.writeFileSync(file, 'edited'); rejects(/integrity/);
  fs.writeFileSync(file, 'one');
  const journal = path.join(bot, 'promotion.json');
  fs.writeFileSync(journal, '{}'); rejects(/promotion/); fs.unlinkSync(journal);
  fs.writeFileSync(path.join(bot, 'owner.json'), '{}'); rejects(/BOT ownership/);
  fs.writeFileSync(path.join(root, '.store.json'), '{}'); rejects(/Store Project ownership/);
});

test('paths, collisions, bounds and text are validated', () => {
  for (const name of ['../bad', '/bad', 'x\\y', '.git/config', 'a/../b', 'C:x', 'a//b', 'NUL', 'x.']) assert.throws(() => freeze({ [name]: 'x' }));
  assert.throws(() => freeze({ A: 'x', a: 'y' }), /collision/);
  assert.throws(() => freeze({ a: 'x', 'a/b': 'y' }), /collision/);
  assert.throws(() => freeze({ a: 'x'.repeat(2 * 1024 * 1024 + 1) }), /byte limit/);
  assert.throws(() => freeze({ a: '\ud800' }), /UTF-8/);
  assert.equal(freeze({ b: 'b', a: 'a' }).revision, freeze({ a: 'a', b: 'b' }).revision);
});

test('directory snapshot rejects symlinks, hardlinks and non-UTF8; frozen source survives edits', async t => {
  const { root, store } = fixture(t, missing); const dir = path.join(root, 'source'); fs.mkdirSync(dir);
  const file = path.join(dir, 'bot.ts'); fs.writeFileSync(file, 'original');
  const prepared = freezeDirectory(dir); fs.writeFileSync(file, 'modified');
  await store.deploy({ id: 'alpha', source, ...prepared });
  assert.equal(store.read('alpha')?.files['bot.ts'], 'original');
  fs.linkSync(file, path.join(dir, 'hard')); assert.throws(() => freezeDirectory(dir), /Linked/); fs.unlinkSync(path.join(dir, 'hard'));
  fs.symlinkSync(file, path.join(dir, 'link')); assert.throws(() => freezeDirectory(dir), /Linked/); fs.unlinkSync(path.join(dir, 'link'));
  fs.writeFileSync(file, Buffer.from([0xff])); assert.throws(() => freezeDirectory(dir));
});

test('actual git probe and local history; later missing git fails closed', async t => {
  const { root, store } = fixture(t);
  const first = await store.deploy({ id: 'alpha', source, ...freeze({ '.gitignore': '*.ts', 'bot.ts': 'one' }) });
  assert.equal(first.mode, 'git');
  assert.ok(fs.existsSync(path.join(root, 'alpha', 'history.git', 'objects')));
  const withoutGit = new BotDeployments({ directory: root, projectId: 'project', runGit: missing });
  await assert.rejects(withoutGit.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision }), /Git unavailable/);
  assert.equal(store.read('alpha')?.deployment.revision, first.revision);
  await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision });
});

test('git failures preserve current and previous; neutral environment/config and no hooks', async t => {
  const calls: string[][] = []; let fail = false;
  const fake: GitRunner = async (args, opts) => {
    calls.push([...args]);
    assert.equal(opts.env.GIT_CONFIG_NOSYSTEM, '1'); assert.equal(opts.env.GIT_DIR, undefined);
    assert.ok(args.some(a => a.startsWith('core.hooksPath=')));
    if (args.includes('--version')) return 'git version test';
    if (args.includes('rev-parse')) return 'a'.repeat(40);
    if (args.includes('init')) fs.mkdirSync(args.at(-1)!, { recursive: true });
    if (fail && args.includes('write-tree')) throw new Error('injected failure');
    return 'a'.repeat(40);
  };
  const { store } = fixture(t, fake);
  const first = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const second = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision });
  fail = true;
  await assert.rejects(store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'three' }), expectedRevision: second.revision }), /injected/);
  assert.equal(store.read('alpha')?.deployment.revision, second.revision);
  assert.equal(store.read('alpha')?.deployment.previous, first.revision);
  assert.ok(!calls.some(args => args.includes('push')));
});

test('interrupted promotion fails closed and explicit offline recovery restores active and previous', async t => {
  const { root, store } = fixture(t, missing);
  const first = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const second = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision });
  const bot = path.join(root, 'alpha');
  const staged = '.staged-11111111-1111-1111-1111-111111111111'; const saved = '.previous-22222222-2222-2222-2222-222222222222';
  fs.mkdirSync(path.join(bot, '.lock')); fs.mkdirSync(path.join(bot, staged));
  fs.writeFileSync(path.join(bot, 'promotion.json'), JSON.stringify({ slotsBefore: JSON.parse(fs.readFileSync(path.join(bot, 'active.json'), 'utf8')), staged, saved, git: false, activeRevision: second.revision, nextRevision: freeze({ 'bot.ts': 'three' }).revision }));
  fs.renameSync(path.join(bot, 'previous'), path.join(bot, saved));
  fs.renameSync(path.join(bot, 'current'), path.join(bot, 'previous'));
  assert.throws(() => store.read('alpha'), /interrupted/);
  await store.recoverInterrupted('alpha');
  assert.equal(store.read('alpha')?.deployment.revision, second.revision);
  await store.restorePrevious('alpha');
  assert.equal(store.read('alpha')?.deployment.revision, first.revision);
});

test('storage symlink boundaries and bounded metadata runtime validation', async t => {
  const { root, store } = fixture(t, missing);
  await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const slot = path.join(root, 'alpha', 'current'); const metadata = path.join(path.dirname(slot), 'active.json');
  const original = fs.readFileSync(metadata, 'utf8');
  fs.writeFileSync(metadata, JSON.stringify({ ...JSON.parse(original), current: {...JSON.parse(original).current, source: { folderId: 42, directory: false }} }));
  assert.throws(() => store.read('alpha'), /metadata/);
  fs.writeFileSync(metadata, 'x'.repeat(16385)); assert.throws(() => store.read('alpha'), /bounded/);
  fs.unlinkSync(metadata); const external = path.join(root, 'external.json'); fs.writeFileSync(external, original); fs.symlinkSync(external, metadata);
  assert.throws(() => store.read('alpha'), /Symlink/); fs.unlinkSync(metadata); fs.writeFileSync(metadata, original);
  fs.linkSync(metadata, path.join(root, 'metadata-hardlink')); assert.throws(() => store.read('alpha'), /bounded/);
  const alias = path.join(root, 'alias'); fs.symlinkSync(root, alias, 'dir');
  assert.throws(() => new BotDeployments({ directory: alias, projectId: 'other' }), /Symlink/);
});

test('Git ref failure after directory swap rolls back both current and previous; unchanged content has no new commit', async t => {
  let head: string | undefined; let serial = 0; let fail = false; let commits = 0;
  const fake: GitRunner = async (args) => {
    if (args.includes('--version')) return 'git';
    if (args.includes('init')) fs.mkdirSync(args.at(-1)!, { recursive: true });
    if (args.includes('rev-parse')) { if (!head) throw new Error('no parent'); return head; }
    if (args.includes('commit-tree')) { commits++; return (++serial).toString(16).padStart(40, '0'); }
    if (args.includes('update-ref')) {
      if (fail) { fail = false; throw new Error('ref failed'); }
      head = args.includes('-d') ? undefined : args[args.indexOf('refs/heads/deployments') + 1];
    }
    return 'a'.repeat(40);
  };
  const { store } = fixture(t, fake);
  const first = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const second = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision });
  const oldHead = head; fail = true;
  await assert.rejects(store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'three' }), expectedRevision: second.revision }), /ref failed/);
  assert.equal(head, oldHead); assert.equal(store.read('alpha')?.deployment.revision, second.revision);
  assert.equal(store.read('alpha')?.deployment.previous, first.revision);
  const before = commits;
  await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: second.revision });
  assert.equal(commits, before);
});

test('abort and concurrent deployment preserve active snapshot', async t => {
  const { root, store } = fixture(t, missing);
  const first = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const controller = new AbortController(); controller.abort();
  await assert.rejects(store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision, signal: controller.signal }));
  let release!: () => void; let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
  const slow: GitRunner = async () => { entered(); await gate; throw new Error('missing'); };
  const other = new BotDeployments({ directory: path.join(root, 'other'), projectId: 'other', runGit: slow });
  const files = { 'bot.ts': 'approved' }; const snapshot = freeze(files);
  const pending = other.deploy({ id: 'beta', source, files, revision: snapshot.revision }); await ready;
  files['bot.ts'] = 'edited';
  const rival = new BotDeployments({ directory: path.join(root, 'other'), projectId: 'other', runGit: missing });
  await assert.rejects(rival.deploy({ id: 'beta', source, ...freeze({ 'bot.ts': 'rival' }) }), /EEXIST/);
  release(); await pending;
  assert.equal(other.read('beta')?.files['bot.ts'], 'approved');
  assert.equal(store.read('alpha')?.deployment.revision, first.revision);
});

test('offline recovery of post-swap crash restores Git head and remains repeatable after partial recovery', async t => {
  let head: string | undefined; let serial = 0;
  const fake: GitRunner = async args => {
    if (args.includes('init')) fs.mkdirSync(args.at(-1)!, { recursive: true });
    if (args.includes('rev-parse')) { if (!head) throw new Error('empty'); return head; }
    if (args.includes('commit-tree')) return (++serial).toString(16).padStart(40, '0');
    if (args.includes('update-ref')) head = args.includes('-d') ? undefined : args[args.indexOf('refs/heads/deployments') + 1];
    return 'a'.repeat(40);
  };
  const { root, store } = fixture(t, fake);
  const first = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'one' }) });
  const second = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'two' }), expectedRevision: first.revision });
  const third = await store.deploy({ id: 'alpha', source, ...freeze({ 'bot.ts': 'three' }), expectedRevision: second.revision });
  const bot = path.join(root, 'alpha');
  const staged = '.staged-11111111-1111-1111-1111-111111111111'; const saved = '.previous-22222222-2222-2222-2222-222222222222';
  fs.mkdirSync(path.join(bot, saved), { recursive: true }); fs.writeFileSync(path.join(bot, saved, 'bot.ts'), 'one');
  const journal = { slotsBefore: {current:second, previous:first}, staged, saved, git: true, activeRevision: second.revision, nextRevision: third.revision, oldCommit: second.gitCommit };
  fs.writeFileSync(path.join(bot, 'promotion.json'), JSON.stringify(journal));
  await store.recoverInterrupted('alpha');
  assert.equal(head, second.gitCommit); assert.equal(store.read('alpha')?.deployment.revision, second.revision);
  // Simulate recovery itself interrupted after all rollback renames/removal, before journal removal.
  fs.writeFileSync(path.join(bot, 'promotion.json'), JSON.stringify(journal));
  await store.recoverInterrupted('alpha');
  assert.equal(store.read('alpha')?.deployment.revision, second.revision);
  assert.equal(store.read('alpha')?.deployment.previous, first.revision);
});

test('direct source slots, external metadata, reserved auxiliaries and fail-closed markers', async t => {
  const {root, store} = fixture(t, missing);
  for (const id of ['runtime', 'deployments']) {
    fs.mkdirSync(path.join(root,id));
    await assert.rejects(store.deploy({id,source,...freeze({'BOT.md':'x'})}), /Reserved/);
  }
  fs.mkdirSync(path.join(root,'unmarked'));
  fs.writeFileSync(path.join(root,'unmarked','active.json'), '{}');
  fs.writeFileSync(path.join(root,'unmarked','promotion.json'), '{}');
  assert.deepEqual(store.snapshots(), []);
  const files = {'BOT.md':'prompt','bot.json':'{}','tools/run.ts':'export {}'};
  await store.deploy({id:'alpha',source,...freeze(files)});
  assert.equal(store.runtimeDirectory('alpha'),path.join(root,'alpha','current'));
  assert.deepEqual(store.read('alpha')?.files,freeze(files).files);
  assert.deepEqual(fs.readdirSync(store.runtimeDirectory('alpha')).sort(),['BOT.md','bot.json','tools']);
  assert.ok(fs.existsSync(path.join(root,'alpha','active.json')));
  assert.equal(store.list().length,1);
  fs.writeFileSync(path.join(root,'alpha','owner.json'),'{bad');
  assert.throws(()=>store.list());
  fs.unlinkSync(path.join(root,'alpha','owner.json'));
  assert.throws(() => store.snapshots(), /ownership/);
});

test('Project ownership is bound to the root, never an extra path segment', async t => {
  const {root, store} = fixture(t, missing);
  assert.throws(()=>new BotDeployments({directory:root,projectId:'other'}),/ownership/);
  const other = new BotDeployments({directory:path.join(root,'separate'),projectId:'other',runGit:missing});
  await store.deploy({id:'alpha',source,...freeze({'BOT.md':'first'})});
  await other.deploy({id:'alpha',source,...freeze({'BOT.md':'second'})});
  assert.notEqual(store.read('alpha')?.deployment.revision,other.read('alpha')?.deployment.revision);
});

test('abort after metadata publication rolls back manifest, slots and real Git head together', async t => {
  const {root,store} = fixture(t);
  const first = await store.deploy({id:'alpha',source,...freeze({'BOT.md':'one'})});
  const second = await store.deploy({id:'alpha',source,...freeze({'BOT.md':'two'}),expectedRevision:first.revision});
  const bot=path.join(root,'alpha');
  const metadata=fs.readFileSync(path.join(bot,'active.json'),'utf8');
  let checks=0;
  const signal={throwIfAborted(){if(++checks===5)throw new Error('injected final abort')}} as AbortSignal;
  await assert.rejects(store.deploy({id:'alpha',source,...freeze({'BOT.md':'three'}),expectedRevision:second.revision,signal}),/injected/);
  assert.equal(checks,5);
  assert.equal(fs.readFileSync(path.join(bot,'active.json'),'utf8'),metadata);
  assert.equal(store.read('alpha')!.deployment.gitCommit,second.gitCommit);
  assert.equal(store.read('alpha')!.deployment.previous,first.revision);
  const {execFileSync}=await import('node:child_process');
  assert.equal(execFileSync('git',[`--git-dir=${path.join(bot,'history.git')}`,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),second.gitCommit);
  assert.equal(fs.existsSync(path.join(bot,'promotion.json')),false);
});

test('offline recovery of interrupted initial activation removes incomplete marker and is repeatable', async t => {
  const {root,store}=fixture(t,missing);
  const first=await store.deploy({id:'alpha',source,...freeze({'BOT.md':'one'})});
  const bot=path.join(root,'alpha');
  fs.writeFileSync(path.join(bot,'promotion.json'),JSON.stringify({slotsBefore:{},staged:'.staged-11111111-1111-1111-1111-111111111111',saved:'.previous-22222222-2222-2222-2222-222222222222',git:false,nextRevision:first.revision}));
  fs.mkdirSync(path.join(bot,'.lock'));
  assert.throws(()=>store.list(),/interrupted/);
  await store.recoverInterrupted('alpha');
  await store.recoverInterrupted('alpha');
  assert.equal(store.read('alpha'),undefined);
  assert.deepEqual(store.list(),[]);
  await store.deploy({id:'alpha',source,...freeze({'BOT.md':'one'})});
});
