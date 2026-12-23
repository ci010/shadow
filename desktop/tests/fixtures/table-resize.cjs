const { app, BrowserWindow } = require('electron')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')

app.setPath('userData', process.argv[2])
app.setPath('sessionData', process.argv[2])

function prepare(css) {
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  // Blink checks the document's functional media results for each active scope.
  for (let i = 0; i < 8; i++) {
    const host = document.body.appendChild(document.createElement('div'))
    host.attachShadow({ mode: 'open' }).innerHTML = '<style>span{color:blue}</style><span>x</span>'
  }
}

function churn() {
  const table = document.body.appendChild(document.createElement('table'))
  for (let i = 0; i < 50_000; i++) {
    const section = i % 2 ? table.createTHead() : table.createTFoot()
    section.insertRow().insertCell().textContent = 'x'
    // Force value resolution before removal; merely constructing DOM is insufficient.
    if (getComputedStyle(section).breakInside !== 'auto') throw Error('Unexpected screen break-inside')
    section.remove()
  }
  table.remove()
}

async function measure() {
  const win = new BrowserWindow({ show: false, width: 800, height: 600, useContentSize: true,
    webPreferences: { sandbox: true, backgroundThrottling: false } })
  const js = source => win.webContents.executeJavaScript(source)
  await win.loadURL('data:text/html,<!doctype html><body></body>')
  const css = readFileSync(resolve(__dirname, '../../../app/src/styles.css'), 'utf8')
  await js(`(${prepare})(${JSON.stringify(css)})`)
  const pid = win.webContents.getOSProcessId()
  function cpu() {
    const seconds = app.getAppMetrics().find(m => m.pid === pid)?.cpu.cumulativeCPUUsage
    if (!Number.isFinite(seconds)) throw Error('Renderer CPU counter unavailable')
    return seconds * 1000
  }
  let width = 800
  async function resize() {
    width = width === 800 ? 900 : 800
    await js(`window.resized = new Promise(resolve => {
      const previous = innerWidth
      function changed() {
        if (innerWidth === previous) return
        removeEventListener('resize', changed)
        resolve()
      }
      addEventListener('resize', changed)
    }); void 0`)
    win.setContentSize(width, 600)
    await js('window.resized')
  }
  async function sample() {
    await resize() // settle initial layout or pending removals before measuring
    const start = cpu()
    for (let i = 0; i < 5; i++) await resize()
    return (cpu() - start) / 5
  }
  const before = await sample()
  await js(`(${churn})()`)
  const after = await sample()
  console.log('RESIZE_CPU ' + JSON.stringify({ before, after }))
}

app.whenReady().then(measure).then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
