import type { MessageBoxOptions } from 'electron'

const releases = 'https://github.com/ci010/shadow/releases'
const feed = 'https://api.github.com/repos/ci010/shadow/releases?per_page=30'
const stable = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/

function newer(candidate: string, current: string) {
  const parts = current.split('.')
  for (const [i, part] of candidate.split('.').entries()) {
    const other = parts[i]!
    if (part !== other) return part.length === other.length ? part > other : part.length > other.length
  }
  return false
}

export function findDesktopUpdate(data: unknown, current: string, platform: string, arch: string) {
  if (!Array.isArray(data) || !stable.test(current)) throw new Error('Invalid release feed or version')
  const suffix = platform === 'darwin' ? `mac-${arch}.zip`
    : platform === 'win32' ? `win-${arch}.exe` : `linux-${arch}.tar.gz`
  let best: { version: string; download: string; page: string } | undefined
  for (const release of data) {
    if (release?.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') continue
    const tag = release.tag_name
    const version = stable.exec(tag)?.[1]
    if (!version || !newer(version, best?.version ?? current)) continue
    const name = `Shadow-${version}-${suffix}`
    if (!Array.isArray(release.assets) || !release.assets.some((asset: unknown) =>
      asset && typeof asset === 'object' && 'name' in asset && asset.name === name &&
      'state' in asset && asset.state === 'uploaded')) continue
    // Never forward a URL supplied by release metadata to the OS.
    best = { version, download: `${releases}/download/${tag}/${name}`, page: `${releases}/tag/${tag}` }
  }
  return best
}

export function createDesktopUpdates(host: {
  current: string
  platform: string
  arch: string
  fetch(url: string, options: RequestInit): Promise<Response>
  prompt(options: MessageBoxOptions): Promise<number>
  open(url: string): Promise<void>
  visible(): boolean
}) {
  const lifetime = new AbortController()
  let running: Promise<void> | undefined
  let manual = false
  async function check() {
    let opening = false
    try {
      const response = await host.fetch(feed, {
        headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store',
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
      })
      if (!response.ok) throw new Error('Release check failed')
      const update = findDesktopUpdate(await response.json(), host.current, host.platform, host.arch)
      if (lifetime.signal.aborted || (!manual && !host.visible())) return
      if (!update) {
        if (manual) await host.prompt({ message: `Shadow ${host.current} 未发现可用更新`, buttons: ['好'] })
        return
      }
      const choice = await host.prompt({
        type: 'info', message: `发现新版本 Shadow ${update.version}`,
        detail: `当前版本：${host.current}。将在浏览器中下载安装包。下载完成后，请从托盘退出 Shadow 再安装。`,
        buttons: ['下载更新', '查看更新说明', '稍后提醒'], defaultId: 0, cancelId: 2,
      })
      if (lifetime.signal.aborted || (choice !== 0 && choice !== 1)) return
      opening = true
      await host.open(choice === 0 ? update.download : update.page)
    } catch {
      if (!lifetime.signal.aborted && (manual || opening)) {
        await host.prompt({ type: 'warning', message: opening ? '无法打开浏览器' : '无法检查更新',
          detail: `请稍后重试，或访问 ${releases}`, buttons: ['好'] }).catch(() => {})
      }
    }
  }
  return {
    check(userInitiated = false) {
      if (lifetime.signal.aborted) return
      manual ||= userInitiated
      return running ??= check().finally(() => { running = undefined; manual = false })
    },
    dispose() { lifetime.abort() },
  }
}
