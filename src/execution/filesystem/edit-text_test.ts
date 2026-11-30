import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { folderFixture } from '../../folders/test-fixtures.ts'
import { readEditableText, safeTextEditingSupported } from './edit-text.ts'

for (const stage of ['before-chdir', 'after-pin'] as const) {
  for (const operation of ['read', 'save'] as const) {
    test(`source ${operation}: a parent swap ${stage} cannot redirect filesystem operations`, {
      skip: !safeTextEditingSupported,
    }, async t => {
      const fixture = await folderFixture(t)
      const base = await realpath(fixture.folders)
      const outside = await realpath(fixture.workspace)
      const directory = join(base, 'parent')
      await mkdir(directory)
      await writeFile(join(directory, 'note.txt'), 'authorized original')
      await writeFile(join(outside, 'note.txt'), 'outside canary')
      const { version } = await readEditableText(base, 'parent/note.txt', new AbortController().signal)
      const input = { base, path: 'parent/note.txt', ...(operation === 'save' ? { edit: { content: 'authorized edit', version } } : {}) }
      const script = `
        import fs from 'node:fs';
        import fsPromises from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        import { runTextEdit } from ${JSON.stringify(new URL('./edit-text-core.ts', import.meta.url).href)};
        const chdir = process.chdir.bind(process);
        const swap = () => {
          fs.renameSync(${JSON.stringify(directory)}, ${JSON.stringify(join(base, 'moved'))});
          fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(directory)});
        };
        process.chdir = (name) => {
          if (name !== 'parent') return chdir(name);
          if (${JSON.stringify(stage)} === 'before-chdir') swap();
          chdir(name);
          if (${JSON.stringify(stage)} === 'after-pin') swap();
        };
        const open = fsPromises.open;
        let staged = false;
        fsPromises.open = async (path, ...args) => {
          if (String(path).includes('.shadow-save-')) {
            const cwd = fs.statSync('.', { bigint: true });
            const moved = fs.statSync(${JSON.stringify(join(base, 'moved'))}, { bigint: true });
            if (path.includes('/') || cwd.dev !== moved.dev || cwd.ino !== moved.ino) throw Error('Unpinned staging file');
            staged = true;
          }
          return open(path, ...args);
        };
        syncBuiltinESMExports();
        try {
          const result = await runTextEdit(${JSON.stringify(input)}, new AbortController().signal);
          console.log(JSON.stringify({ ...result, staged }));
        } catch (error) {
          console.log(JSON.stringify({ status: error.status }));
        }
      `
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
        timeout: 5000, maxBuffer: 4096, env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      })
      const result = JSON.parse(stdout)
      if (stage === 'before-chdir') assert.deepEqual(result, { status: 409 })
      else if (operation === 'read') assert.equal(result.content, 'authorized original')
      else {
        assert.match(result.version, /^[a-f0-9]{64}$/)
        assert.equal(result.staged, true)
      }
      assert.equal(await readFile(join(outside, 'note.txt'), 'utf8'), 'outside canary')
      assert.deepEqual(await readdir(outside), ['note.txt'])
      const moved = join(base, 'moved')
      assert.equal(await readFile(join(moved, 'note.txt'), 'utf8'),
        stage === 'after-pin' && operation === 'save' ? 'authorized edit' : 'authorized original')
      assert.deepEqual(await readdir(moved), ['note.txt'])
    })
  }
}

test('safe source editing fails closed without a supported pinning primitive', { skip: safeTextEditingSupported }, async t => {
  const { folders } = await folderFixture(t)
  await writeFile(join(folders, 'note.txt'), 'original')
  await assert.rejects(readEditableText(folders, 'note.txt', new AbortController().signal), { status: 501 })
})
