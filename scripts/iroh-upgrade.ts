// Stop Child first and get Main's ID from its trusted local settings.
// node --import tsx scripts/iroh-upgrade.ts --config child.json --main-id <64 hex>
// node --import tsx scripts/iroh-upgrade.ts --config child.json --restore
import { runUpgrade } from '../src/runtime/child-upgrade-cli.ts'
export { runUpgrade }

if (import.meta.main) {
  try { console.log(await runUpgrade(process.argv.slice(2))) } catch (error) {
    console.error(error instanceof Error ? error.message : 'Child upgrade failed')
    process.exitCode = 1
  }
}
