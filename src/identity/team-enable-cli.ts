import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { openIdentityStore } from './store.ts'
import { TeamStore } from './team-store.ts'

const args = process.argv.slice(2)
const [home, user] = args
if (!process.stdin.isTTY || !process.stdout.isTTY || args.length !== 2 || !isAbsolute(home) ||
  !existsSync(join(home, 'projects.json')) || !existsSync(join(home, 'identity', 'users.sqlite')) ||
  !/^[a-z][a-z0-9_-]{0,31}$/.test(user)) {
  throw new Error('请在 Main 本机私密终端运行：node src/identity/team-enable-cli.ts /绝对路径/Main/dataDir 首位已登记用户名')
}

const db = openIdentityStore(home)
try {
  const team = new TeamStore(db)
  if (team.initial()) throw new Error('工作台已开通，初始用户不可更换')
  console.log(`方案 C：从仅账号门户切换为共享工作台（Main 数据目录：${JSON.stringify(home)}）。
所有已认证用户（包括今后登记的用户）都可查看所有 Project 及其全部现有和未来的 Web 会话历史，
并可使用共享工具、访问工作区文件和执行命令。订阅和会话归属不限制访问，不能用于隔离隐私。
所有既有无主 Web 会话将统一归首位已登记用户 ${user}，原 Bot 和自动化归属不变。
这是一次性开通，初始用户不可更换。若不同意，请按回车取消。`)
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const phrase = `确认开通方案C ${user}`
    if (await terminal.question(`请手动输入「${phrase}」：`) !== phrase) throw new Error('确认不匹配，未开通')
    team.enable(user)
    console.log('共享工作台已开通，将在 Main 下次启动时生效。初始用户：', user)
  } finally { terminal.close() }
} finally { db.close() }
