import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import vue from '@vitejs/plugin-vue'
import { createServer } from 'vite'
import { groupToolActivity } from './tool-activity.ts'
import { videoReceipt, videoSummary } from './tool-video.ts'

const prefix = 'uploads/native-video/' + 'a'.repeat(64)
const frame = { time: 1.25, path: prefix + '.png' }
const audio = { time: 1, path: prefix + '.wav' }
const receipt = { status: 'completed', frames: 1, audio: true, preview: { frames: [frame], audio } }

test('video previews accept only typed, session-relative artifacts with finite timestamps', () => {
  const frames = [frame, { ...frame, path: prefix + '.jpeg' }, audio, null, { ...frame, time: -1 },
    ...['https://example.com/x.png', prefix + '.jpeg?x', prefix + '../x.jpeg', 'uploads/x.png', prefix.toUpperCase() + '.png'].map(path => ({ time: 0, path }))]
  const result = JSON.stringify({ ...receipt, preview: { frames, audio: frame } })
  const video = videoReceipt('video.view', result)!
  assert.equal(videoSummary('video.view', { videoId: 'video_1', startSeconds: 60, endSeconds: 72.25, fps: 0.5 }, video),
    'video_1 · 01:00–01:12.25 · 0.5 fps · Frames: 1')
  assert.deepEqual(video.frames, frames.slice(0, 2))
  assert.equal(video.audio, undefined)
  assert.ok(video.unavailable)
  assert.ok(videoReceipt('video.view', 'legacy')?.unavailable)
  assert.ok(videoReceipt('video.view', '{"status":"completed","previewUnavailable":true}')?.unavailable)
  assert.equal(videoReceipt('video.metadata', result)?.frames.length, 0)
  assert.equal(videoReceipt('read', result), undefined)
  const orphan = groupToolActivity([{ event: 'tool_result', toolName: 'video.view', content: JSON.stringify(receipt) }]).get(0)!
  assert.deepEqual(orphan.entries[0].video?.audio, audio)
})

// One second of silent PCM to exercise the shared player without a device or network dependency.
function wav() {
  const bytes = Buffer.alloc(8044, 128)
  bytes.write('RIFF'); bytes.writeUInt32LE(8036, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(8000, 28)
  bytes.writeUInt16LE(1, 32); bytes.writeUInt16LE(8, 34); bytes.write('data', 36); bytes.writeUInt32LE(8000, 40)
  return bytes
}

test('live and restored video cards load scoped media on expansion, zoom frames and play audio', {
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY,
}, async t => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const artifacts = join(root, '..', '.test-artifacts')
  await mkdir(artifacts, { recursive: true })
  const dir = await mkdtemp(join(artifacts, 'video-preview-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }))
  const server = await createServer({ root, configFile: false, logLevel: 'error', cacheDir: join(dir, 'cache'),
    optimizeDeps: { noDiscovery: true }, server: { host: '127.0.0.1', port: 0 },
    plugins: [vue(), {
      name: 'video-fixture',
      resolveId(id) { if (id === '/fixture.js') return '\0fixture' },
      load(id) {
        if (id !== '\0fixture') return
        return `import {createApp,ref,h} from 'vue';
          import ToolActivityGroup from '/src/components/ToolActivityGroup.vue';
          import ImageViewer from '/src/components/ImageViewer.vue';
          import {groupToolActivity} from '/src/tool-activity.ts';
          const image=ref(), batch=ref();
          window.show=(result,name='video.view')=>{
            const call={event:'tool_call',content:'',toolCallId:'v',toolCall:{name,arguments:{videoId:'video_1'}}};
            batch.value=groupToolActivity(result ? [call,{event:'tool_result',toolCallId:'v',content:JSON.stringify(result)}] : [call]).get(0);
          };
          window.complete=()=>window.show(${JSON.stringify(receipt)});
          location.search ? window.complete() : window.show();
          createApp({render:()=>h('main',{style:'width:296px'},[
            h(ToolActivityGroup,{batch:batch.value,apiBase:location.origin+'/projects/p',sessionId:'web:chat-preview',defaultOpen:true,previewImage:v=>image.value=v}),
            image.value && h(ImageViewer,{image:image.value,onClose:()=>image.value=undefined})
          ])}).mount('#app');`
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const url = new URL(req.url!, 'http://fixture')
          if (url.pathname === '/video') {
            res.setHeader('Set-Cookie', 'fixture=yes; HttpOnly; Path=/')
            res.setHeader('Content-Type', 'text/html')
            return res.end('<div id="app"></div><script type="module" src="/fixture.js"></script>')
          }
          if (url.pathname !== '/projects/p/api/media') return next()
          const path = url.searchParams.get('path')
          if (req.headers.cookie !== 'fixture=yes' || url.searchParams.get('chatId') !== 'chat-preview' || ![frame.path, audio.path].includes(path!)) {
            res.statusCode = 403; return res.end()
          }
          res.setHeader('Content-Type', path === audio.path ? 'audio/wav' : 'image/png')
          res.end(path === audio.path ? wav() : Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==', 'base64'))
        })
      },
    }],
  })
  await server.listen()
  t.after(() => server.close())
  const main = join(dir, 'main.cjs')
  await writeFile(main, `const {app,BrowserWindow}=require('electron');
    app.setPath('userData',require('node:path').join(process.cwd(),'profile'));
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}});
      win.webContents.on('console-message',e=>{if(e.level==='error')console.error(e.message)});
      for(const mode of ['', '?history']) {
        await win.loadURL(${JSON.stringify(server.resolvedUrls!.local[0] + 'video')}+mode);
        await win.webContents.executeJavaScript(\`(async()=>{
          const q=s=>document.querySelector(s);
          const check=(ok,label)=>{if(!ok)throw Error(label+': '+document.body.innerText)};
          const until=async(fn,label)=>{for(let i=0;i<160;i++){if(fn())return;await new Promise(r=>setTimeout(r,40))}check(false,label)};
          await until(()=>q('.tool-call-header'),'mount');
          check(!q('.tool-video'),'collapsed');
          q('.tool-call-header').click();
          await until(()=>q('.tool-entry-content'),'expand');
          if(!location.search)window.complete();
          await until(()=>q('.frames img')?.naturalWidth,'decode');
          check(q('.frames').textContent.includes('1.25') && q('audio').preload==='none','timestamps and lazy audio');
          check(q('.tool-video').scrollWidth<=q('.tool-video').clientWidth,'narrow layout');
          q('.media-toolbar button').click();
          await until(()=>q('audio')?.currentTime>0,'play');
          if(location.search){
            q('.frames button').click();
            await until(()=>q('dialog.image-viewer[open] img')?.naturalWidth,'zoom');
          }else{
            q('.frames img').dispatchEvent(new Event('error'));
            await until(()=>q('.tool-video [role=status]'),'missing preview');
            window.show({status:'completed',width:320,height:240,durationSeconds:3,sourceFps:24,hasAudio:false},'video.metadata');
            await until(()=>q('.tool-video').textContent.includes('320 × 240 · 3 s · 24 fps'),'metadata');
            window.show({status:'failed',reason:'invalid clip'});
            await until(()=>q('.activity-failed') && q('.failure')?.textContent.includes('invalid clip'),'failure');
          }
        })()\`,true);
      }
      app.exit(0);
    }).catch(err=>{console.error(err);app.exit(1)});`)
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot','WINDIR','PATH','Path','ComSpec','PATHEXT','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR']) env[key] = process.env[key]
  for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TMP','TEMP','TMPDIR','XDG_CONFIG_HOME']) env[key] = dir
  const electron = createRequire(new URL('../../desktop/package.json', import.meta.url))('electron')
  await promisify(execFile)(electron, [main], { cwd: dir, env, windowsHide: true, timeout: 60000 })
})
