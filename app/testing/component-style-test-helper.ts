import { readFileSync } from 'node:fs'
import type { SFCDescriptor } from 'vue/compiler-sfc'

/** Include external styles alongside inline styles in fixtures for src/components/*.vue. */
export function componentStyles({ styles }: SFCDescriptor): string {
  return styles.map(style => style.src
    ? readFileSync(new URL(`../src/components/${style.src}`, import.meta.url), 'utf8')
    : style.content).join('\n')
}
