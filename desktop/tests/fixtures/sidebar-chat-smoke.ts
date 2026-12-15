import assert from 'node:assert/strict'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
app.setPath('userData', join(process.cwd(), 'profile'))
app.on('window-all-closed', () => {})
async function main() {
  await app.whenReady()
  const window = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false } })
  window.webContents.on('console-message', details => console.log(details.level, details.message))
  const run = (source: string) => window.webContents.executeJavaScript(source)
  const wait = async (source: string) => {
    for (let i = 0; i < 400; i++) { if (await run(source)) return; await delay(50) }
    throw Error(`Timeout: ${source} ${await run('document.body.innerText')}`)
  }
  try {
    await window.loadURL(new URL('__activity', process.env.ACTIVITY_SMOKE_URL).href)
    await wait(`document.querySelector('.session-folder-chip')?.textContent === 'shadow'`)
    assert.equal(await run(`!!document.querySelector('.chats-heading')`), false)
    assert.equal(await run(`document.querySelector('.chat-new .tree-primary').textContent.trim()`), 'New conversation')
    assert.equal(await run(`document.querySelectorAll('.session-folder-chip').length`), 1)
    assert.equal(await run(`document.querySelector('.legacy-chats').textContent.includes('from scratch')`), false)
    assert.equal(await run(`document.querySelector('time').textContent`), '2 minutes ago')
    const sizes = await run(`({button:document.querySelector('.chat-new').getBoundingClientRect().height,row:document.querySelector('.session-select').getBoundingClientRect().height,buttonWidth:document.querySelector('.chat-new-row').getBoundingClientRect().width,listWidth:document.querySelector('.legacy-chats').getBoundingClientRect().width})`)
    assert.equal(sizes.button, sizes.row)
    assert.equal(sizes.buttonWidth, sizes.listWidth)
    const aligned = await run(`(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const icon = rect('.chat-new .tree-icon'), chatIcon = rect('.session-select .tree-icon');
      const label = rect('.chat-new .tree-primary'), chatLabel = rect('.session-select .tree-primary');
      const kbd = rect('.chat-new kbd'), button = rect('.chat-new');
      return {icon: icon.x, chatIcon: chatIcon.x, label: label.x, chatLabel: chatLabel.x, kbd: kbd.right, right: button.right, kbdAfterLabel: kbd.left > label.left};
    })()`)
    assert.equal(aligned.icon, aligned.chatIcon)
    assert.equal(aligned.label, aligned.chatLabel)
    assert.ok(Math.abs(aligned.kbd - aligned.right) < 0.01)
    assert.equal(aligned.kbdAfterLabel, true)
    for (const dark of [false, true]) {
      for (const selected of [false, true]) {
        const treatment = await run(`(() => {
          document.documentElement.classList.toggle('dark', ${dark});
          const chip = document.querySelector('.session-folder-chip:not(.is-scratch)');
          const row = chip.closest('.tree-item'); row.classList.toggle('selected', ${selected});
          const css = getComputedStyle(chip), kbd = getComputedStyle(document.querySelector('.chat-new kbd'));
          return {height: chip.getBoundingClientRect().height, rowHeight: row.getBoundingClientRect().height, shadow:css.boxShadow, weight:css.fontWeight, color:css.color, secondary:css.getPropertyValue('--c-text-secondary').trim(), kbdBorder:kbd.borderTopWidth, kbdHeight:document.querySelector('.chat-new kbd').getBoundingClientRect().height};
        })()`)
        assert.equal(treatment.height, 16)
        assert.equal(treatment.rowHeight, sizes.row)
        assert.notEqual(treatment.shadow, 'none')
        assert.equal(treatment.weight, '500')
        assert.ok(parseFloat(treatment.kbdBorder) > 0 && parseFloat(treatment.kbdBorder) <= 1)
        assert.ok(treatment.kbdHeight < sizes.row)
      }
    }
    await run(`document.documentElement.classList.remove('dark'); document.querySelectorAll('.tree-item.selected').forEach(row => row.classList.remove('selected'))`)
    await run(`document.querySelector('.chat-new').click()`)
    assert.equal(await run(`window.__activity.scratch`), 1)
    assert.equal(await run(`!!document.querySelector('[aria-label="Group chats by folder"], .chats-heading')`), false)
    await run(`document.querySelector('.folders-header [aria-haspopup="menu"]').click()`)
    await wait(`!!document.querySelector('.folder-menu')`)
    assert.deepEqual(await run(`Array.from(document.querySelectorAll('.folder-menu button'), el => el.textContent.trim())`), ['Open folder', 'Clone repository'])
    await run(`document.querySelector('.folder-menu-backdrop').click()`)
    await run(`document.querySelector('[aria-label="Collapse folders"]').click()`)
    await wait(`!!document.querySelector('.folders-sidebar.is-rail')`)
    assert.equal(await run(`!!document.querySelector('.chat-new kbd')`), false)
    const rail = await run(`({newX:document.querySelector('.chat-new .tree-icon').getBoundingClientRect().x, chatX:document.querySelector('.session-select .tree-icon').getBoundingClientRect().x})`)
    assert.equal(rail.newX, rail.chatX)
    await run(`window.__activity.grouped = true`)
    await wait(`!!document.querySelector('.project-toggle')`)
    assert.equal(await run(`document.querySelectorAll('.folders-header-actions button').length`), 1)
    const header = () => run(`(() => {
      const row = document.querySelector('.folders-header'), name = row.querySelector('.project-toggle-name');
      return [row.getBoundingClientRect().height, getComputedStyle(name).fontSize, getComputedStyle(name).fontWeight,
        name.getBoundingClientRect().left - row.closest('aside').getBoundingClientRect().left,
        getComputedStyle(row.querySelector('.folders-header-actions')).opacity];
    })()`)
    const desktop = await run(`matchMedia('(hover: hover) and (pointer: fine)').matches && !matchMedia('(any-pointer: coarse)').matches`)
    assert.deepEqual(await header(), [32, '13px', '500', 40, desktop ? '0' : '1'])
    // Hidden BrowserWindows cannot receive native pointer movement.
    const debug = window.webContents.debugger
    debug.attach('1.3')
    await debug.sendCommand('DOM.enable')
    await debug.sendCommand('CSS.enable')
    const { root } = await debug.sendCommand('DOM.getDocument')
    const { nodeId } = await debug.sendCommand('DOM.querySelector', { nodeId: root.nodeId, selector: '.folders-header' })
    await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] })
    assert.deepEqual(await header(), [32, '13px', '500', 40, '1'])
    await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] })
    debug.detach()
    await run(`document.querySelector('.folders-header-actions button').focus()`)
    assert.equal((await header())[4], '1')
    await run(`document.activeElement.blur()`)
    window.setContentSize(390, 800)
    await wait(`innerWidth <= 700`)
    assert.deepEqual(await header(), [44, '13px', '500', 40, '1'])
    window.setContentSize(1000, 800)
    await wait(`innerWidth > 700`)
    await run(`document.querySelector('.project-toggle').click()`)
    await wait(`!!document.querySelector('.project-disclosure[inert]')`)
    await run(`document.querySelector('.project-toggle').click()`)
    await wait(`!!document.querySelector('.project-disclosure:not([inert])')`)
    await run(`document.querySelector('.folders-header [aria-haspopup="menu"]').click()`)
    await wait(`!!document.querySelector('.folder-menu button')`)
    await run(`document.querySelector('.folder-menu button').click()`)
    await wait(`!!document.querySelector('.registered-folders summary')`)
    await run(`document.querySelector('.registered-folders summary').click()`)
    await wait(`!!document.querySelector('.registered-folder button:enabled')`)
    await run(`document.querySelector('.registered-folder button').click()`)
    assert.equal(await run(`window.__activity.operation`), 'shadowmove')
    console.log('SIDEBAR_CHAT_OK')
  } finally { window.destroy() }
}
main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
