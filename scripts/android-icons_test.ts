import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { androidIcons, res } from './android-icons.ts';

test('Android launcher resources match the logo and use a full-bleed adaptive layer', async () => {
  const background = await readFile(resolve(res, 'values/ic_launcher_background.xml'), 'utf8');
  assert.match(background, /<color name="ic_launcher_background">#101016<\/color>/);
  let count = 0;
  for await (const { file, png } of androidIcons()) {
    const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
    const expected = await sharp(png).raw().toBuffer();
    assert.equal(info.width, info.height, file);
    assert.equal(info.channels, file.endsWith('_foreground.png') ? 3 : 4, file);
    assert.equal(data.length, expected.length, file);
    // Ignore PNG encoding differences and allow minor platform rounding in sharp.
    const error = data.reduce((sum, value, i) => sum + Math.abs(value - expected[i]), 0);
    assert.ok(error / data.length < 0.5, `Regenerate ${file} with node scripts/android-icons.ts`);
    count++;
  }
  assert.equal(count, 15);
});
