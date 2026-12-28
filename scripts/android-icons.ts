// Regenerate with: node scripts/android-icons.ts
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';

export const res = resolve(import.meta.dirname, '../mobile/android/app/src/main/res');
const logo = resolve(import.meta.dirname, '../app/src/assets/shadow-logo.png');
const densities = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

export async function* androidIcons() {
  // The 512px master is a finished tile. Crop inside the bevel on all four
  // corners so even a square launcher never shows a second outline.
  const art = sharp(logo).extract({ left: 52, top: 52, width: 408, height: 408 })
    .flatten({ background: '#101016' });
  for (const [density, scale] of Object.entries(densities)) {
    const path = resolve(res, `mipmap-${density}/ic_launcher`);
    // Android masks the central 72dp of a 108dp layer. Continue the dark
    // edge pixels through the motion allowance instead of shrinking the S.
    const padding = 18 * scale;
    const foreground = await art.clone().resize(72 * scale).extend({
      top: padding, bottom: padding, left: padding, right: padding, extendWith: 'copy',
    }).png().toBuffer();
    yield { file: `${path}_foreground.png`, png: foreground };

    // Pre-26 launchers need the final silhouette, with no outer inset.
    const size = 48 * scale;
    for (const round of [false, true]) {
      const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
        <rect width="100%" height="100%" rx="${size / (round ? 2 : 4)}"/>
      </svg>`);
      const png = await art.clone().resize(size).ensureAlpha()
        .composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
      yield { file: `${path}${round ? '_round' : ''}.png`, png };
    }
  }
}

if (import.meta.main) {
  for await (const { file, png } of androidIcons()) await writeFile(file, png);
}
