import { isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'
import { invite, openIdentityStore } from './store.ts'

const [home, user] = process.argv.slice(2)
if (!process.stdout.isTTY || !home || !isAbsolute(home) || !existsSync(join(home, 'projects.json')) || !user) {
  throw new Error('Run in a private terminal: node src/identity/invite-cli.ts /absolute/Main/dataDir username')
}
const db = openIdentityStore(home)
try { console.log('Private enrollment ticket (10 minutes):', invite(db, user)) }
finally { db.close() }
