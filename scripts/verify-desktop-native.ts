import { irohNativePackage } from './backend-bundle.ts'

// Run in Electron Node mode with the relocated backend/dist as cwd. Importing
// the binding is enough; never construct an endpoint or initialize networking.
export function nativeProbeArgs(version: string): string[] {
  return ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { join } from 'node:path';
    const require = createRequire(import.meta.url);
    const [version, native] = process.argv.slice(1);
    for (const name of ['@number0/iroh', native]) {
      const manifest = name + '/package.json';
      assert.equal(require.resolve(manifest), join(process.cwd(), 'node_modules', manifest));
      assert.equal(require(manifest).version, version);
    }
    const { default: iroh } = await import('@number0/iroh');
    assert.equal(iroh.__napiBindingTarget, 'native');
    const binding = require.resolve(native);
    assert.ok(binding.endsWith('.node') && require.cache[binding]?.loaded);
    const { default: sharp } = await import('sharp');
    const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'red' } }).png().toBuffer();
    assert.equal((await sharp(png).metadata()).format, 'png');
    const esbuild = require('esbuild');
    assert.match(esbuild.transformSync('let x: number = 42', { loader: 'ts' }).code, /42/);
    console.log('SHADOW_NATIVE_OK');
  `, version, irohNativePackage()]
}
