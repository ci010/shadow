import { isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { invite, openIdentityStore } from './store.ts'

const [home, user, flag] = process.argv.slice(2)
if (!process.stdout.isTTY || !process.stdin.isTTY || !home || !isAbsolute(home) || !existsSync(join(home, 'projects.json')) ||
  !/^[a-z][a-z0-9_-]{0,31}$/.test(user ?? '') || (flag !== undefined && flag !== '--recover') || process.argv.length > 5) {
  throw new Error('Run in a private terminal: node src/identity/invite-cli.ts /absolute/Main/dataDir username [--recover]')
}
if (flag) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const phrase = `恢复 ${user}`
    const answer = await terminal.question(`请先通过独立渠道核实 ${user} 本人身份。确认后将立即撤销其全部设备、登录态和恢复码。\n输入「${phrase}」确认，直接回车取消：`)
    if (answer !== phrase) throw new Error('已取消，未恢复账号')
  } finally { terminal.close() }
}
const db = openIdentityStore(home)
try { console.log('一次性邀请码（10 分钟内有效，仅私下交给本人）：', invite(db, user, flag ? 'recover' : 'join')) }
finally { db.close() }
