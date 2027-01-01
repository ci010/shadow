import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'

app.setPath('userData', join(process.cwd(), 'profile'))
app.on('window-all-closed', () => {})

async function main() {
  await app.whenReady()
  const window = new BrowserWindow({ show: false, width: 1100, height: 844,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } })
  await window.webContents.session.setProxy({ mode: 'direct' })
  const execute = (code: string) => window.webContents.executeJavaScript(code)
  const wait = async (code: string) => {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) { if (await execute(code)) return; await delay(40) }
    throw new Error(`Timed out: ${code}\n${await execute('document.body.innerText')}`)
  }
  const type = async (text: string) => {
    await execute(`{const input=document.querySelector('.composer-input .reference-composer');input.focus();input.textContent=${JSON.stringify(text)};input.dispatchEvent(new Event('input',{bubbles:true}));}`)
    await delay(20)
  }
  const key = (extra = '') => execute(`(() => {const input=document.querySelector('.composer-input .reference-composer');const event=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,${extra}});input.dispatchEvent(event);return event.defaultPrevented;})()`)
  const screenshot = async (name: string, bounds?: Electron.Rectangle) => {
    if (!process.env.COMPOSER_SCREENSHOTS) return
    await delay(60)
    await writeFile(join(process.env.COMPOSER_SCREENSHOTS, name + '.png'), (await window.webContents.capturePage(bounds)).toPNG())
  }
  try {
    await window.loadURL(new URL('__composer', process.env.COMPOSER_SMOKE_URL).href)
    await wait(`window.__composerFixture?.state().activeSessionId === 'web:chat-composer-fixture' && window.__composerFixture.state().mounted && !window.__composerFixture.state().loadingHistory && !!document.querySelector('.composer-input .reference-composer')`)
    await execute(`window.__composerFixture.state().currentWorkdir={kind:'local',displayPath:'C:\\\\fixture',available:true}`)
    if (process.env.PHOTO_ONLY === '1') {
      await wait(`!window.__composerFixture.state().submissionBusy`)
      await type('Photo draft')
      await execute(`(async () => {
        const canvas = document.createElement('canvas'); canvas.width = 2560; canvas.height = 1920;
        const context = canvas.getContext('2d'), pixels = context.createImageData(2560,1920);
        const data = new Uint32Array(pixels.data.buffer);
        for (let i=0; i<data.length; ++i) data[i] = 0xff000000 | Math.imul(i, 2654435761);
        context.putImageData(pixels,0,0);
        const jpeg = await new Promise(resolve => canvas.toBlob(resolve,'image/jpeg',.97));
        // Synthetic EXIF orientation 6 (90 degrees clockwise).
        const exif = new Uint8Array([255,225,0,34,69,120,105,102,0,0,73,73,42,0,8,0,0,0,1,0,18,1,3,0,1,0,0,0,6,0,0,0,0,0,0,0]);
        const file = new File([jpeg.slice(0,2),exif,jpeg.slice(2)],'photo.jpg',{type:'image/jpeg'});
        const picker = document.querySelector('.composer-file-input'), files = new DataTransfer();
        picker.click = () => {}; window.__composerFixture.state().openAttachmentPicker('library');
        files.items.add(file); picker.files=files.files; picker.dispatchEvent(new Event('change',{bubbles:true}));
        const request = window.fetch, fixture = window.__composerFixture;
        fixture.samples=[]; fixture.postAttempts=0;
        window.fetch = async (url,init) => {
          if (new URL(String(url), location.origin).pathname.endsWith('/chat/upload')) {
            const upload = init.body instanceof FormData ? init.body.get('file') : init.body, image = await createImageBitmap(upload);
            fixture.samples.push([image.width,image.height,upload.size < file.size,upload === file]); image.close();
            if (fixture.samples.length === 1) return new Promise((_,reject) => init.signal.addEventListener('abort',()=>reject(init.signal.reason)));
            if (fixture.samples.length === 2) return Response.json({error:'Upload failed'},{status:503});
            return Response.json({path:'/fixture/photo.jpg'});
          }
          if (String(url).endsWith('/chat/send')) { ++fixture.postAttempts; throw new Error('Unconfirmed'); }
          return request(url,init);
        };
      })()`)
      await wait(`document.querySelectorAll('.photo-quality button')[1]?.getAttribute('aria-pressed') === 'true'`)
      await key()
      await wait(`window.__composerFixture.samples.length === 1 && !!document.querySelector('.attachment-transfer [role=status]')`)
      assert.deepEqual(await execute(`window.__composerFixture.samples[0]`), [1920,2560,false,true])
      await execute(`document.querySelector('.attachment-transfer button').click()`)
      await wait(`document.querySelector('.attachment-transfer button')?.textContent.includes('Retry')`)
      assert.equal(await execute(`window.__composerFixture.state().inputText`), 'Photo draft')
      window.setContentSize(390, 844)
      await wait(`document.querySelector('.chat-workspace').classList.contains('mobile-chat')`)
      assert.equal(await execute(`document.documentElement.scrollWidth > innerWidth`), false)
      await execute(`document.querySelectorAll('.photo-quality button')[0].click()`)
      await execute(`document.querySelector('.attachment-transfer button').click()`)
      await wait(`document.querySelector('.composer-error')?.textContent.includes('Upload failed')`)
      assert.deepEqual(await execute(`window.__composerFixture.samples[1]`), [1536,2048,true,false])
      assert.equal(await execute(`window.__composerFixture.postAttempts`), 0)
      await execute(`document.querySelector('.attachment-transfer button').click()`)
      await wait(`document.querySelector('.composer-error')?.textContent.includes('Unconfirmed')`)
      assert.equal(await execute(`!!document.querySelector('.attachment-transfer')`), false)
      assert.equal(await execute(`window.__composerFixture.postAttempts`), 1)
      assert.equal(await execute(`document.querySelectorAll('.attachment-chip').length`), 1)
      console.log('COMPOSER_SMOKE_OK')
      return
    }
    if (process.env.VOICE_ONLY === '1') {
      // Exercise the real ChatTab send path at the final-transcript boundary.
      await wait(`!window.__composerFixture.state().submissionBusy`)
      await execute(`window.__composerFixture.reset()`)
      await execute(`{const clipboardData=new DataTransfer();clipboardData.setData('text/plain','Long draft '.repeat(500));
        document.querySelector('.composer-input .reference-composer').dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));}`)
      await wait(`!!document.querySelector('.attachment-chip')`)
      await execute(`window.__composerFixture.state().composer.$.setupState.acceptTranscript('Not with an attachment', true)`)
      assert.equal(await execute(`window.__composerFixture.state().inputText`), 'Not with an attachment')
      assert.equal(await execute(`window.__composerFixture.uploads.length`), 0)
      await execute(`document.querySelector('.attachment-chip button').click()`)
      await wait(`!document.querySelector('.attachment-chip')`)
      await type('Keep draft')
      await execute(`window.__composerFixture.state().composer.$.setupState.acceptTranscript('Dictated', true)`)
      assert.equal(await execute(`window.__composerFixture.state().inputText`), 'Keep draft\nDictated')
      await type('')
      await execute(`window.__composerFixture.state().composer.$.setupState.acceptTranscript('/help', true)`)
      assert.equal(await execute(`window.__composerFixture.state().inputText`), '/help')
      assert.equal(await execute(`window.__composerFixture.sent.length`), 0)
      await type('')
      const mic = `document.querySelector('[data-composer-microphone]')`
      await wait(`${mic}?.getAttribute('aria-disabled') === 'false'`)
      // Exercise the real pointer and focus sequence on the microphone.
      const clickControl = async (selector: string) => {
        const point = await execute(`(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)} })()`)
        window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
      }
      // Offscreen Electron does not normally dispatch focusout when disabling a button.
      window.webContents.debugger.attach('1.3')
      await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      await execute(`${mic}.focus()`)
      const position = () => execute(`(() => { const {x, y}=${mic}.getBoundingClientRect(); return {x, y} })()`)
      const before = await position()
      await clickControl('[data-composer-microphone]')
      await wait(`!!document.querySelector('.audio-mic-recording')`)
      assert.deepEqual(await position(), before)
      assert.equal(await execute(`document.querySelector('.audio-feedback')?.textContent.includes('test-asr')`), true)
      assert.equal(await execute(`document.querySelector('.audio-feedback').getBoundingClientRect().height > 0`), true)
      assert.equal(await execute(`document.querySelector('.audio-setup')`), null)
      await clickControl('[data-composer-microphone]')
      await wait(`window.__composerFixture.state().inputText === '语音转写结果'`)
      assert.equal(await execute(`window.__composerFixture.sent.length`), 0)
      await type('Edited preview')
      assert.equal(await execute(`window.__composerFixture.state().inputText`), 'Edited preview')
      await type('')
      await execute(`window.__composerFixture.audioSettings(true)`)
      await wait(`document.querySelector('.audio-settings')?.textContent.includes('test-asr')`)
      assert.equal(await execute(`document.querySelector('.audio-settings input[type=checkbox]').checked`), false)
      await clickControl('.audio-settings button[aria-pressed]')
      await wait(`!!document.querySelector('.audio-settings button[aria-pressed=true]')`)
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F8' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F8' })
      await wait(`document.querySelector('.audio-settings kbd')?.textContent === 'F8'`)
      await execute(`document.querySelector('.audio-settings input[type=checkbox]').click()`)
      await execute(`window.__composerFixture.audioSettings(false)`)
      await wait(`window.__composerFixture.state().mounted && !window.__composerFixture.state().loadingHistory`)
      await execute(`window.__composerFixture.reset()`)
      await wait(`!!document.querySelector('.audio-auto-send')`)
      assert.equal(await execute(`${mic}.getAttribute('aria-keyshortcuts')`), 'F8')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F8' })
      await wait(`!!document.querySelector('.audio-mic-recording')`)
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F8' })
      await wait(`window.__composerFixture.sent.length === 1 && !window.__composerFixture.state().submissionBusy`)
      const voice = await execute(`window.__composerFixture.sent[0]`)
      assert.equal(voice.content, '语音转写结果')
      assert.equal(voice.chatId, 'chat-composer-fixture')
      assert.equal(voice.media?.length ?? 0, 0)

      // The unaddressed draft uses the current Project's audio, not its send route.
      await execute(`localStorage.setItem('shadow.audio.dictation:'+location.origin+'/projects/fixture','true'); window.__composerFixture.showFirst()`)
      await wait(`!!document.querySelector('.compose-first [data-talk-preference][aria-disabled=false]')`)
      assert.equal(await execute(`document.querySelector('[data-talk-preference]').getAttribute('aria-keyshortcuts')`), 'F8')
      assert.equal(await execute(`document.querySelector('.audio-auto-send')`), null)
      const record = async () => {
        await clickControl('[data-talk-preference]')
        await wait(`!!document.querySelector('.compose-first .composer-box .audio-mic-recording')`)
        await wait(`document.querySelector('.compose-heading .audio-feedback')?.textContent.includes('test-asr')`)
        await clickControl('[data-talk-preference]')
        await wait(`document.querySelector('.reference-composer').textContent.includes('语音转写结果')`)
      }
      await record()
      assert.deepEqual(await execute(`window.__composerFixture.firstMessages`), [])
      assert.equal(await key(), true)
      await wait(`!!document.querySelector('.destination-menu')`)
      await clickControl('.project-card[data-project-id=fixture]')
      await type('')
      await wait(`!!document.querySelector('.audio-auto-send')`)
      await record()
      await wait(`window.__composerFixture.firstMessages.length === 1`)
      assert.deepEqual(await execute(`window.__composerFixture.firstMessages`), [['fixture','语音转写结果']])
      await type('')
      await execute(`window.__composerFixture.state().attach([new File(['test'],'draft.txt')])`)
      await execute(`window.__composerFixture.state().composer.$.setupState.acceptTranscript('Review', true)`)
      await wait(`document.querySelector('.reference-composer').textContent.includes('Review')`)
      assert.equal(await execute(`window.__composerFixture.firstMessages.length`), 1)
      await execute(`document.querySelector('.attachment-chip button').click()`)
      await type('')
      await clickControl('.dictation-button')
      await wait(`!!document.querySelector('.audio-mic-recording')`)
      for (let count = 1; count <= 2; count++) {
        await execute(`window.__composerFixture.speak()`)
        await wait(`document.querySelector('.reference-composer').textContent.split('语音转写结果').length === ${count + 1}`)
        assert.equal(await execute(`document.querySelector('.dictation-button').getAttribute('aria-pressed')`), 'true')
      }
      assert.equal(await execute(`window.__composerFixture.firstMessages.length`), 1)
      // Deselecting the project must cancel, even though the audio fallback is unchanged.
      await clickControl('.project-card[data-project-id=fixture]')
      await wait(`!!document.querySelector('.audio-mic-idle')`)
      await type('')
      window.setContentSize(400, 800)
      await wait(`!!document.querySelector('.project-choice button')`)
      await execute(`document.querySelector('.project-choice button').click()`)
      await wait(`document.querySelectorAll('.ui-select-option').length === 9`)
      await execute(`document.querySelectorAll('.ui-select-option')[1].click()`)
      await wait(`document.querySelector('.project-choice .ui-select-label')?.textContent==='Default' && !!document.querySelector('.workspace-node')`)
      await screenshot('draft-400')
      for (const width of [400, 320]) {
        // Simulate a keyboard that shrinks the pane without changing layout viewport height.
        window.setContentSize(width, 800)
        await execute(`document.querySelector('#app').style.height='450px'`)
        await wait(`innerWidth===${width} && document.querySelector('.compose-first').clientHeight===450`)
        await screenshot('draft-keyboard-' + width, { x: 0, y: 0, width, height: 450 })
        assert.ok(await execute(`(() => {
          const pane=document.querySelector('.compose-first'), list=pane.querySelector('.workspace-list')
          const buttons=[...pane.querySelectorAll('.composer-toolbar button')]
          const path=list.querySelector('.workspace-path')
          return pane.clientWidth===pane.scrollWidth && pane.clientHeight===pane.scrollHeight
            && list.clientHeight>=108 && list.scrollHeight>list.clientHeight && path.scrollWidth<=path.clientWidth
            && buttons.length===6 && buttons.every(b=>b.clientWidth>=44 && b.clientHeight>=44)
            && pane.querySelector('.model-label').clientWidth>=60
        })()`), 'mobile draft controls and workspace paths fit at ' + width)
      }
      await execute(`document.querySelector('#app').style.height=''`)
      window.setContentSize(1100, 844)
      await wait(`!!document.querySelector('.project-card[aria-pressed=true]')`)
      await screenshot('draft-desktop')
      console.log('COMPOSER_SMOKE_OK')
      return
    }
    if (process.env.CONTEXT_ONLY === '1') {
      await execute(`window.__composerFixture.showQQ()`)
      await wait(`!!document.querySelector('.channel-conversation-settings button') && !window.__composerFixture.state().loadingHistory`)
      const open = async () => {
        await wait(`!document.querySelector('.overlay-leave-active, .mobile-sheet-leave-active')`)
        await execute(`document.querySelector('.channel-conversation-settings button').click()`)
        await wait(`!!document.querySelector('.model-menu-context')`)
        await execute(`document.querySelector('.model-menu-context').click()`)
        await wait(`!!document.querySelector('.model-option')`)
      }
      await open()
      assert.match(await execute(`document.querySelector('.model-option').textContent`), /400K/)
      assert.equal(await execute(`document.querySelectorAll('.model-option').length`), 4)
      await execute(`Array.from(document.querySelectorAll('.model-option')).find(el=>el.textContent.includes('1M')).click()`)
      await wait(`window.__composerFixture.patches.at(-1)?.patch.contextWindow === 1000000`)
      await open()
      assert.match(await execute(`document.querySelector('.model-option[aria-pressed="true"]').textContent`), /1M/)
      await execute(`document.querySelector('.model-option').click()`)
      await wait(`window.__composerFixture.patches.at(-1)?.patch.contextWindow === null`)
      await open()
      assert.match(await execute(`document.querySelector('.model-option[aria-pressed="true"]').textContent`), /400K/)
      await execute(`document.querySelector('.model-option').click()`)
      await wait(`!document.querySelector('.model-menu')`)
      await execute(`window.__composerFixture.contextWindow=256000;window.dispatchEvent(new CustomEvent('shadow:config-changed',{detail:{projectId:'fixture'}}))`)
      await delay(150)
      await open()
      assert.match(await execute(`document.querySelector('.model-option[aria-pressed="true"]').textContent`), /256K/)
      await execute(`document.querySelector('.model-option').click()`)
      await wait(`!document.querySelector('.model-menu')`)
      const openAutomationSettings = async (page: string) => {
        await wait(`!document.querySelector('.overlay-leave-active, .mobile-sheet-leave-active')`)
        await execute(`document.querySelector('.channel-conversation-settings button').click()`)
        await wait(`!!document.querySelector('.model-menu-${page}')`)
        await execute(`document.querySelector('.model-menu-${page}').click()`)
        await wait(`!!document.querySelector('${page === 'effort' ? '.effort-option' : '.model-option'}')`)
      }
      await execute(`window.__composerFixture.showAutomation()`)
      await wait(`!!document.querySelector('.channel-conversation-settings button') && !window.__composerFixture.state().loadingHistory`)
      assert.equal(await execute(`document.querySelectorAll('.composer-input .reference-composer').length`), 0)
      assert.match(await execute(`document.querySelector('.channel-conversation-settings').textContent`), /This automation conversation/)
      assert.match(await execute(`document.querySelector('.channel-conversation-settings button').textContent`), /Project.*gpt-project/)
      await openAutomationSettings('model')
      await execute(`document.querySelector('.model-option[title="gpt-override@fixture"]').click()`)
      await wait(`!window.__composerFixture.state().savingSettings && window.__composerFixture.config.model === 'gpt-override@fixture'`)
      assert.deepEqual(await execute(`window.__composerFixture.patches.at(-1)`), { key: 'cron:fixture:first', patch: { model: 'gpt-override@fixture' } })
      await openAutomationSettings('effort')
      await execute(`Array.from(document.querySelectorAll('.effort-option')).find(el=>el.textContent.trim()==='High').click()`)
      await wait(`!window.__composerFixture.state().savingSettings && window.__composerFixture.config.reasoningEffort === 'high'`)
      await openAutomationSettings('context')
      await execute(`Array.from(document.querySelectorAll('.model-option')).find(el=>el.textContent.includes('1M')).click()`)
      await wait(`!window.__composerFixture.state().savingSettings && window.__composerFixture.config.contextWindow === 1000000`)
      window.setContentSize(390, 844)
      await execute(`window.__composerFixture.showAutomation(1)`)
      await wait(`!!document.querySelector('.channel-conversation-settings button') && !window.__composerFixture.state().loadingHistory`)
      assert.match(await execute(`document.querySelector('.channel-conversation-settings button').textContent`), /Project.*gpt-project/)
      assert.equal(await execute(`document.documentElement.scrollWidth > innerWidth`), false)
      await openAutomationSettings('model')
      await execute(`document.querySelector('.model-option[title="gpt-agent@fixture"]').click()`)
      await wait(`!window.__composerFixture.state().savingSettings && window.__composerFixture.config.model === 'gpt-agent@fixture'`)
      assert.deepEqual(await execute(`window.__composerFixture.configs['cron:fixture:first']`), { model: 'gpt-override@fixture', thinking: { type: 'enabled' }, reasoningEffort: 'high', contextWindow: 1000000 })
      await execute(`window.__composerFixture.showAutomation()`)
      await wait(`!window.__composerFixture.state().loadingHistory && document.querySelector('.channel-conversation-settings button')?.textContent.includes('gpt-override')`)
      await openAutomationSettings('model')
      await execute(`document.querySelector('.model-option:not([title])').click()`)
      await wait(`!window.__composerFixture.state().savingSettings && !window.__composerFixture.config.model`)
      assert.equal(await execute(`window.__composerFixture.patches.at(-1).patch.model`), null)
      await execute(`window.__composerFixture.state().viewingPhysicalId='historical-fixture'`)
      await wait(`!document.querySelector('.channel-conversation-settings')`)
      console.log('COMPOSER_SMOKE_OK')
      return
    }
    const pastedText = 'long clipboard text\n'.repeat(250)
    const paste = (text: string) => execute(`{
      const clipboardData=new DataTransfer(); clipboardData.setData('text/plain',${JSON.stringify(text)});
      document.querySelector('.composer-input .reference-composer').dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    }`)
    await paste('Short paste stays inline')
    await wait(`document.querySelector('.reference-composer').textContent === 'Short paste stays inline'`)
    await type('Queue this exact text')
    await paste(pastedText)
    await wait(`!!document.querySelector('.composer-attachments .attachment-chip')`)
    assert.equal(await execute(`document.querySelector('.reference-composer').textContent`), 'Queue this exact text')
    if (process.env.FOLLOW_UP_ONLY === '1') {
      const followUp = `window.__composerFixture.followUp('web:chat-composer-fixture','Review this')`
      assert.equal(await execute(`window.__composerFixture.followUp('web:chat-other','Wrong target')`), false)
      assert.equal(await execute(`{const state=window.__composerFixture.state(); state.loadingHistory=true; try { ${followUp} } finally { state.loadingHistory=false }}`), false)
      const route = '/chat/fixture/web:chat-composer-fixture'
      for (const path of [route.replace('fixture', 'other'), route + '?automation=job', route + '-other']) {
        await execute(`window.__composerFixture.navigate('${path}')`)
        assert.equal(await execute(followUp), false, path)
      }
      await execute(`window.__composerFixture.navigate('${route}')`)
      await execute(`localStorage.setItem(window.__composerFixture.state().composerKey,'Edited elsewhere')`)
      assert.equal(await execute(followUp), false)
      assert.equal(await execute(`localStorage.getItem(window.__composerFixture.state().composerKey)`), 'Edited elsewhere')
      await execute(`localStorage.setItem(window.__composerFixture.state().composerKey,'Queue this exact text')`)
      await execute(`document.activeElement.blur()`)
      assert.equal(await execute(followUp), true)
      await wait(`document.activeElement === document.querySelector('.composer-input .reference-composer')`)
      const expectedDraft = 'Queue this exact text\n\nReview this'
      assert.equal(await execute(`window.__composerFixture.state().inputText`), expectedDraft)
      assert.equal(await execute(`localStorage.getItem(window.__composerFixture.state().composerKey)`), expectedDraft)
      assert.equal(await execute(`document.querySelectorAll('.composer-attachments .attachment-chip').length`), 1)
      await execute(`window.__composerFixture.ask('input')`)
      assert.equal(await execute(followUp), false, 'must not become a pending answer')
      assert.equal(await execute(`window.__composerFixture.sent.length`), 0)
      assert.equal(await execute(`window.__composerFixture.uploads.length`), 0)
      console.log('COMPOSER_SMOKE_OK')
      return
    }
    assert.equal(await execute(`window.__composerFixture.uploads.length`), 0, 'pasting does not upload before send')
    await execute(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Control',ctrlKey:true,bubbles:true}))`)
    await wait(`!!document.querySelector('button[aria-label="Add to queue"] .i-lucide-list-plus')`)
    assert.match(await execute(`document.querySelector('.composer-hint').textContent`), /Ctrl\+Enter.*queue/)
    await key('ctrlKey:true')
    await wait(`window.__composerFixture.sent.length === 1`)
    assert.equal(await execute(`window.__composerFixture.sent[0].delivery`), 'queue')
    const sent = await execute(`window.__composerFixture.sent[0]`) as { content: string; media: string[] }
    assert.match(sent.content, /^Queue this exact text\n\n<attachment-references/)
    assert.ok(!sent.content.includes('long clipboard text'), 'the message contains the reference, not the pasted body')
    assert.equal(sent.media.length, 1)
    assert.match(sent.media[0]!, /\.txt$/)
    assert.equal(await execute(`window.__composerFixture.uploadedText`), pastedText)
    await execute(`document.dispatchEvent(new KeyboardEvent('keyup',{key:'Control',bubbles:true}));window.__composerFixture.reset()`)
    await type('Click to queue')
    await execute(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Control',ctrlKey:true,bubbles:true}))`)
    await wait(`!!document.querySelector('button[aria-label="Add to queue"]')`)
    await execute(`document.querySelector('button[aria-label="Add to queue"]').click()`)
    await wait(`window.__composerFixture.sent.length === 2`)
    assert.equal(await execute(`window.__composerFixture.sent[1].delivery`), 'queue')
    await execute(`window.dispatchEvent(new Event('blur'));window.__composerFixture.reset()`)
    await type('Ordinary send')
    assert.equal(await key('shiftKey:true'), false)
    assert.equal(await key('isComposing:true'), false)
    assert.equal(await key('repeat:true'), false)
    assert.equal(await execute(`window.__composerFixture.sent.length`), 2)
    await key()
    await wait(`window.__composerFixture.sent.length === 3`)
    assert.equal(await execute(`window.__composerFixture.sent[2].delivery`), undefined)
    await execute(`window.__composerFixture.ask('input')`)
    await wait(`!!document.querySelector('.yield-question .yield-prompt') && !!document.querySelector('.composer-reply-context')`)
    assert.equal(await execute(`document.querySelectorAll('.reference-composer, textarea').length`), 1)
    assert.equal(await execute(`document.querySelector('.composer-input .reference-composer').getAttribute('aria-describedby')`), await execute(`document.querySelector('.composer-reply-context').id`))
    await execute(`document.querySelector('.composer-input .reference-composer').focus()`)
    await wait(`document.activeElement === document.querySelector('.composer-input .reference-composer')`)
    await type('/my literal custom answer')
    await execute(`{const input=document.querySelector('.composer-file-input');input.click=()=>{};window.__composerFixture.state().openAttachmentPicker();const files=new DataTransfer();files.items.add(new File(['Fixture attachment'],'notes.txt'));input.files=files.files;input.dispatchEvent(new Event('change',{bubbles:true}));window.__composerFixture.reject=true;}`)
    await wait(`!!document.querySelector('.attachment-chip')`)
    const sentBefore = await execute(`window.__composerFixture.sent.length`)
    await key()
    await wait(`document.querySelector('.yield-error')?.textContent.includes('Synthetic answer conflict')`)
    assert.equal(await execute(`document.querySelector('.composer-input .reference-composer').textContent`), '/my literal custom answer')
    assert.equal(await execute(`document.querySelectorAll('.attachment-chip').length`), 1)
    assert.equal(await execute(`window.__composerFixture.sent.length`), sentBefore)
    await execute(`window.__composerFixture.reject=false`)
    await key()
    await wait(`window.__composerFixture.answers.length === 2 && !document.querySelector('.yield-question')`)
    assert.deepEqual(await execute(`window.__composerFixture.answers.at(-1).media`), ['C:\\fixture\\uploads\\notes.txt'])
    assert.equal(await execute(`document.querySelector('.composer-input .reference-composer').textContent`), '')
    await execute(`window.__composerFixture.ask('input')`)
    await wait(`!!document.querySelector('.yield-question') && !!document.querySelector('.composer-reply-context')`)
    await screenshot('composer-desktop')
    window.setContentSize(390, 844)
    await delay(100)
    await wait(`document.querySelector('.chat-workspace').classList.contains('mobile-chat')`)
    assert.equal(await execute(`document.documentElement.scrollWidth > innerWidth`), false)
    assert.equal(await execute(`document.querySelectorAll('.reference-composer, textarea').length`), 1)
    const inputOverlapsAction = await execute(`(() => {
      const input=document.querySelector('.composer-input .reference-composer').getBoundingClientRect();
      return Array.from(document.querySelectorAll('.composer-submit button')).some(button => {
        const rect=button.getBoundingClientRect();
        return rect.width>0 && rect.height>0 && input.left<rect.right && input.right>rect.left && input.top<rect.bottom && input.bottom>rect.top;
      });
    })()`)
    assert.equal(inputOverlapsAction, false, 'Text input must not overlap microphone, stop or send actions')
    await screenshot('composer-mobile')
    await type('My narrow-screen answer')
    assert.equal(await key(), false, 'Mobile keeps native newline input')
    await execute(`document.querySelector('button[aria-label="Send answer"]').click()`)
    await wait(`window.__composerFixture.answers.at(-1)?.text === 'My narrow-screen answer'`)
    await execute(`window.__composerFixture.showQQ()`)
    await wait(`!!document.querySelector('.channel-conversation-settings button') && !window.__composerFixture.state().loadingHistory`)
    assert.equal(await execute(`document.querySelectorAll('.composer-input .reference-composer').length`), 0, 'QQ history stays read-only')
    // The compact trigger shows effective values, not a "Default" prefix.
    const assertInheritedModel = async () => {
      assert.equal(await execute(`window.__composerFixture.state().explicitModel`), '')
      assert.match(await execute(`document.querySelector('.channel-conversation-settings button').textContent`), /gpt-agent.*Low.*fixture/)
    }
    await assertInheritedModel()
    assert.equal(await execute(`document.documentElement.scrollWidth > innerWidth`), false)
    await screenshot('qq-model-mobile')
    const openSettings = async (page: 'model' | 'effort' | 'context') => {
      await wait(`!document.querySelector('.overlay-leave-active, .mobile-sheet-leave-active')`)
      await execute(`document.querySelector('.channel-conversation-settings button').click()`)
      await wait(`!!document.querySelector('.model-menu-${page}')`)
      await execute(`document.querySelector('.model-menu-${page}').click()`)
      await wait(`!!document.querySelector('${page !== 'effort' ? '.model-option' : '.effort-option'}')`)
    }
    await openSettings('context')
    assert.match(await execute(`document.querySelector('.model-option').textContent`), /400K/)
    await execute(`Array.from(document.querySelectorAll('.model-option')).find(el=>el.textContent.includes('1M')).click()`)
    await wait(`window.__composerFixture.patches.at(-1)?.patch.contextWindow === 1000000`)
    assert.deepEqual(await execute(`window.__composerFixture.patches.at(-1)`), { key: 'bot:fixture:bot:qq:group%3Afixture', patch: { contextWindow: 1000000 } })
    await openSettings('context')
    assert.match(await execute(`document.querySelector('.model-option[aria-pressed="true"]').textContent`), /1M/)
    await execute(`document.querySelector('.model-option').click()`)
    await wait(`window.__composerFixture.patches.at(-1)?.patch.contextWindow === null`)
    await execute(`window.__composerFixture.patches.length=0`)
    await openSettings('model')
    await execute(`document.querySelector('.model-option[title="gpt-override@fixture"]').click()`)
    await wait(`window.__composerFixture.patches.length === 1 && !window.__composerFixture.state().savingSettings`)
    assert.deepEqual(await execute(`window.__composerFixture.patches[0]`), {
      key: 'bot:fixture:bot:qq:group%3Afixture', patch: { model: 'gpt-override@fixture' },
    })
    await openSettings('effort')
    await execute(`Array.from(document.querySelectorAll('.effort-option')).find(el=>el.textContent.trim()==='High').click()`)
    await wait(`window.__composerFixture.patches.length === 2 && !window.__composerFixture.state().savingSettings`)
    assert.deepEqual(await execute(`window.__composerFixture.patches[1].patch`), { thinking: { type: 'enabled' }, reasoningEffort: 'high' })
    await execute(`window.__composerFixture.rejectSettings=true`)
    await openSettings('model')
    await execute(`document.querySelector('.model-option:not([title])').click()`)
    await wait(`document.querySelector('.channel-conversation-settings [role="alert"]')?.textContent.includes('(409)')`)
    assert.match(await execute(`document.querySelector('.channel-conversation-settings button').textContent`), /gpt-override.*High/)
    await execute(`window.__composerFixture.rejectSettings=false`)
    await openSettings('model')
    await execute(`document.querySelector('.model-option:not([title])').click()`)
    await wait(`window.__composerFixture.patches.length === 4 && !window.__composerFixture.state().savingSettings`)
    await openSettings('effort')
    await execute(`document.querySelector('.effort-option').click()`)
    await wait(`window.__composerFixture.patches.length === 5 && !window.__composerFixture.state().savingSettings`)
    assert.deepEqual(await execute(`window.__composerFixture.config`), {})
    await assertInheritedModel()
    window.setContentSize(1100, 844)
    await delay(100)
    await screenshot('qq-model-desktop')
    await execute(`window.__composerFixture.state().viewingPhysicalId='historical-fixture'`)
    await wait(`!document.querySelector('.channel-conversation-settings')`)
    for (const [index, id] of ['bot:fixture:bot:discord:fixture', 'bot:fixture:bot:feishu:fixture', 'discord:legacy', 'feishu:legacy'].entries()) {
      window.setContentSize(index % 2 ? 390 : 1100, 844)
      await execute(`window.__composerFixture.showChannel(${JSON.stringify(id)})`)
      await wait(`!!document.querySelector('.channel-conversation-settings button') && !window.__composerFixture.state().loadingHistory`)
      assert.equal(await execute(`document.querySelectorAll('.composer-input .reference-composer').length`), 0)
      await assertInheritedModel()
      const previous = await execute(`window.__composerFixture.patches.length`)
      await openSettings('model')
      await execute(`document.querySelector('.model-option[title="gpt-override@fixture"]').click()`)
      await wait(`window.__composerFixture.patches.length === ${previous + 1} && !window.__composerFixture.state().savingSettings`)
      assert.deepEqual(await execute(`window.__composerFixture.patches.at(-1)`), { key: id, patch: { model: 'gpt-override@fixture' } })
      await openSettings('effort')
      await execute(`Array.from(document.querySelectorAll('.effort-option')).find(el=>el.textContent.trim()==='High').click()`)
      await wait(`window.__composerFixture.patches.length === ${previous + 2} && !window.__composerFixture.state().savingSettings`)
      assert.deepEqual(await execute(`window.__composerFixture.patches.at(-1)`), { key: id, patch: { thinking: { type: 'enabled' }, reasoningEffort: 'high' } })
      assert.equal(await execute(`document.documentElement.scrollWidth > innerWidth`), false)
      if (index < 2) await screenshot(index ? 'feishu-model-mobile' : 'discord-model-desktop')
      await execute(`window.__composerFixture.state().viewingPhysicalId='historical-fixture'`)
      await wait(`!document.querySelector('.channel-conversation-settings')`)
    }
    assert.deepEqual(await execute(`window.__composerFixture.configs['bot:fixture:bot:qq:group%3Afixture']`), {}, 'Other channel changes leave QQ untouched')
    await execute(`window.__composerFixture.showWeb()`)
    await wait(`!!document.querySelector('.composer-input .reference-composer') && !window.__composerFixture.state().loadingHistory`)
    await execute(`window.__composerFixture.ask('input');window.__composerFixture.showDedicated()`)
    await wait(`!!document.querySelector('.yield-custom textarea')`)
    await execute(`{const input=document.querySelector('.yield-custom textarea');input.value='Ctrl+Enter submits the dedicated answer';input.dispatchEvent(new Event('input',{bubbles:true}));}`)
    await delay(20)
    await execute(`document.querySelector('.yield-custom textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}))`)
    await wait(`window.__composerFixture.answers.at(-1)?.text === 'Ctrl+Enter submits the dedicated answer'`)
    console.log('COMPOSER_SMOKE_OK')
  } finally { window.destroy() }
}

main().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
