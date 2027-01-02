import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { mobileSocketFixture } from './mobile-ws-fixture.ts'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { pdfViewerAssets } from '../pdf-viewer-assets.ts'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))

test('native boot gates browser preview, pairs securely, and unmounts on background and revoked resume', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `mobile-client-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const server = await createServer({
    configFile: false, root: resolve(root, 'app'), logLevel: 'error', mode: 'mobile',
    cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { entries: [], noDiscovery: true },
    plugins: [pdfViewerAssets(), vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') }), {
      name: 'mobile-native-fixture',
      enforce: 'pre',
      resolveId(id) {
        if (id === '@capacitor/core') return '\0capacitor-core-fixture'
        if (id === '@capacitor/app') return '\0capacitor-app-fixture'
        if (id === '/mobile-fixture.ts') return '\0mobile-fixture'
      },
      load(id) {
        if (id === '\0capacitor-core-fixture') return `
          export const Capacitor = {isNativePlatform: () => window.__mobile.native, isPluginAvailable: name => name === "ShadowIroh" || (name === "ShadowUpdates" && location.search.includes('updates'))};
          export const registerPlugin = name => name === 'ShadowIroh' ? {
            discover: async ({endpointIds}) => ({ endpointIds: endpointIds.filter(id => id === window.__mobile.local) }),
            open: async ({target,create}) => {
              const m = window.__mobile;
              if (m.peer && m.peer !== target.endpointId) throw Error('Previous tunnel still open');
              m.peer = target.endpointId;
              m.origin = create || !m.rotate ? 'http://127.0.0.1:49401' : 'http://127.0.0.1:49402';
              return {origin:m.origin,peerId:'b'.repeat(64)};
            },
            status: async () => ({path:'direct'}),
            residency: async () => ({active:!!window.__mobile.service}),
            startResidency: async ({ms}) => {
              const m=window.__mobile;
              if (m.denied) throw Error();
              m.service=ms; return {active:true};
            },
            stopResidency: async () => { window.__mobile.service=0 },
            limitResidency: async ({ms}) => { if(window.__mobile.service) window.__mobile.service=ms },
            addListener: async (name,handler) => { window.__mobile.stopped=handler;return {remove:async()=>{}} },
            close: async () => { window.__mobile.origin=undefined; window.__mobile.peer=undefined },
            update: async ({target}) => { window.__mobile.route=target },
          } : name === 'ShadowUpdates' ? {
            status: async () => ({version:'1.2.3',automatic:!!window.__mobile.automatic}),
            setAutomatic: async ({enabled}) => { window.__mobile.automatic=enabled },
            check: async () => { window.__mobile.checked=true },
          } : ({
            get: async () => ({value:window.__mobile.stored}),
            set: async ({value}) => {window.__mobile.stored=value},
            remove: async () => {window.__mobile.stored=null},
          });`
        if (id === '\0capacitor-app-fixture') return `
          export const App = {
            addListener:async (_event, handler) => {window.__mobile.state=handler; return {remove:async () => {}}},
            getState:async () => ({isActive:true}),
          };`
        if (id !== '\0mobile-fixture') return
        return `
          import 'uno.css'; import '/src/styles.css';
          import {startMobileClient} from '/src/mobile-bootstrap.ts';
          import {createApp} from 'vue';
          import MobileAdministration from '/src/components/MobileAdministration.vue';
          import {browserIoCapabilities} from '/src/io/adapters.ts';
          const fixture=window.__mobile={native:new URL(location.href).searchParams.has('native'), stored:null, calls:[], revoked:false};
          ${mobileSocketFixture}
          window.fetch=async (input, init) => {
            const request = new Request(input,init);
            fixture.calls.push({url:request.url, method:request.method, authorization:request.headers.get('authorization'), signal:request.signal});
            const path = new URL(request.url).pathname;
            if(path==='/nodes/v1/mobile/settings') return Response.json({enabled:true,port:3125,allowLanHttp:true,managedByEnvironment:false,state:'listening',endpoint:'http://192.168.1.10:3125',error:null,sessions:[]});
            if(path==='/nodes/v1/mobile/pairing') return Response.json({url:'http://192.168.1.10:3125',code:'abcd-abcd-abcd-abcd-abcd-abcd',expiresAt:new Date(Date.now()+300000).toISOString()});
            if(path==='/mobile/v1/iroh/target') return Response.json({kind:'iroh', endpointId:'a'.repeat(64), addresses:['192.168.1.2:3999']});
            if(path==='/mobile/v1/pair') return Response.json({version:2,accessToken:'synthetic-native-access-token',expiresAt:null});
            if(path==='/mobile/v1/session' && fixture.deferCheck) await new Promise(resolve=>{fixture.verify=resolve});
            if(path==='/mobile/v1/session' && fixture.offline) throw new TypeError('offline');
            if(path==='/mobile/v1/session') return fixture.revoked ? new Response(null,{status:401}) : Response.json({version:2,authenticated:true,expiresAt:null});
            if(path==='/api/live/ws') return fixture.revoked || fixture.legacy ? new Response(null,{status:401}) : fixture.ticket(request);
            if(path==='/api/projects') return Response.json({version:1,projects:[{id:'default',name:'Default',createdAt:''}]});
            if(path.endsWith('/api/sessions')) return Response.json([]);
            if(path.endsWith('/api/config')) return Response.json({agent:{model:'fixture',workspace:'synthetic'}});
            if(path==='/api/inbox') return Response.json({threads:[]});
            if(path==='/projects/default/api/runtime/client-diagnostics') {
              fixture.report = await request.json();
              return Response.json({id:fixture.report.id});
            }
            return Response.json({});
          };
          if(new URL(location.href).searchParams.has('admin')) {createApp(MobileAdministration,{apiBase:location.origin}).mount('#app');fixture.ready=true;} else {
          fixture.dispose=await startMobileClient(); fixture.capabilities=browserIoCapabilities(); fixture.ready=true;}
        `
      },
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (!request.url?.startsWith('/__mobile')) return next()
          response.setHeader('Content-Type', 'text/html')
          response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"></head><body><div id="app"></div><script>window.__mobileErrors=[];addEventListener("error",event=>window.__mobileErrors.push(event.message));addEventListener("unhandledrejection",event=>window.__mobileErrors.push(String(event.reason)));</script><script type="module" src="/mobile-fixture.ts"></script></body></html>')
        })
      },
    }],
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  t.after(() => server.close())
  const origin = server.resolvedUrls?.local[0]
  assert.ok(origin)
  await writeFile(resolve(directory, 'main.cjs'), `
    const {app,BrowserWindow}=require('electron');
    const assert=require('node:assert/strict');
    app.setPath('userData',require('node:path').join(process.cwd(),'profile'));
    app.on('window-all-closed',()=>{});
    const wait=async (win, source) => {for(let i=0;i<300;i++){if(await win.webContents.executeJavaScript(source))return;await new Promise(r=>setTimeout(r,100))}throw new Error('Timed out: '+source+' '+await win.webContents.executeJavaScript('JSON.stringify({errors:window.__mobileErrors,body:document.body.innerText})'))};
    app.whenReady().then(async()=>{
      const win=new BrowserWindow({show:false,width:390,height:844,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false}});
      try{
        await win.loadURL(process.env.MOBILE_FIXTURE_URL+'__mobile');
        await wait(win,'window.__mobile?.ready');
        assert.match(await win.webContents.executeJavaScript('document.body.innerText'),/Mobile client unavailable/);
        assert.equal(await win.webContents.executeJavaScript('window.__mobile.calls.length'),0);
        await win.loadURL(process.env.MOBILE_FIXTURE_URL+'__mobile?native=1');
        await wait(win,'window.__mobile?.ready');
        await wait(win,'!!document.querySelector("#phone-pairing")');
        assert(await win.webContents.executeJavaScript('!document.querySelector(".mobile-updates")'));
        await win.loadURL(process.env.MOBILE_FIXTURE_URL+'__mobile?native=1&updates');
        await wait(win,'window.__mobile?.ready && document.querySelector(".mobile-updates")?.innerText.includes("Version 1.2.3")');
        await win.webContents.executeJavaScript('document.querySelector(".mobile-updates input").click();document.querySelector(".mobile-updates button").click()');
        await wait(win,'window.__mobile.automatic && window.__mobile.checked');
        assert(await win.webContents.executeJavaScript('window.__mobile.capabilities.filter(c=>["camera","microphone","screen"].includes(c.id)).every(c=>!c.available&&c.reason.includes("not supported"))'));
        assert(await win.webContents.executeJavaScript('window.__mobile.capabilities.filter(c=>["file","form"].includes(c.id)).every(c=>c.available)'));
        const sizes=await win.webContents.executeJavaScript('({overflow:document.documentElement.scrollWidth>innerWidth,inputs:[...document.querySelectorAll("input,textarea")].map(n=>n.getBoundingClientRect().height),button:document.querySelector("form button").getBoundingClientRect().height})');
        assert.equal(sizes.overflow,false); assert(sizes.inputs.every(h=>h>=48)); assert(sizes.button>=48);
        const pair=()=>win.webContents.executeJavaScript('document.querySelector("#phone-pairing").value=["Shadow-Phone/1","https://main.example","abcdef-abcdef-abcdef-abcdef"].join(String.fromCharCode(10));document.querySelector("#phone-pairing").dispatchEvent(new Event("input"));document.querySelector("form").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));');
        await pair();
        await wait(win,'!!document.querySelector(".app-shell")');
        await wait(win,'window.__mobile.sockets[0]?.subscribed');
        assert(await win.webContents.executeJavaScript('window.__mobile.stored.includes("synthetic-native-access-token")'));
        assert.equal(await win.webContents.executeJavaScript('Object.values(localStorage).some(value=>value.includes("synthetic-native-access-token"))'),false);
        assert(await win.webContents.executeJavaScript('!document.querySelector("#mobile-keepalive")'));
        // The diagnostics action remains available without an active failure notice.
        await win.webContents.executeJavaScript('document.querySelector(".mobile-menu-trigger").click()');
        await wait(win,'!!document.querySelector(".mobile-preferences-toggle")');
        await win.webContents.executeJavaScript('document.querySelector(".mobile-preferences-toggle").click()');
        await wait(win,'document.body.innerText.includes("Connection diagnostics")');
        await win.webContents.executeJavaScript('[...document.querySelectorAll("button")].find(b=>b.textContent.includes("Connection diagnostics")).click()');
        await wait(win,'document.body.innerText.includes("Send to project: default")');
        assert(await win.webContents.executeJavaScript('!window.__mobile.report && document.querySelector(".status-popover").scrollWidth <= document.querySelector(".status-popover").clientWidth'));
        await win.webContents.executeJavaScript('document.querySelector(".status-popover .actions button").click()');
        await wait(win,'window.__mobile.report && document.body.innerText.includes("Report sent.") && document.body.innerText.includes(window.__mobile.report.id)');
        assert(await win.webContents.executeJavaScript('window.__mobile.calls.some(c=>c.url.endsWith("/api/runtime/client-diagnostics") && c.authorization && c.method==="POST")'));
        assert.doesNotMatch(await win.webContents.executeJavaScript('JSON.stringify(window.__mobile.report)'),/synthetic-native|main.example|https?:/);
        await win.webContents.executeJavaScript('window.__mobile.state({isActive:false})');
        await wait(win,'document.body.innerText.includes("Connection paused")');
        assert.equal(await win.webContents.executeJavaScript('!!document.querySelector(".app-shell")'),false);
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets.every(s=>s.closed)'));
        assert(await win.webContents.executeJavaScript('window.__mobile.calls.filter(c=>c.authorization).every(c=>c.signal.aborted)'));
        await win.webContents.executeJavaScript('window.__mobile.revoked=true;window.__mobile.state({isActive:true})');
        await wait(win,'document.body.innerText.includes("Connect to Main")');
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets.every(s=>s.closed)'));
        assert.equal(await win.webContents.executeJavaScript('window.__mobile.stored'),null);
        // Legacy Main denies only the ticket. Keep the grant for retry after upgrade.
        await win.webContents.executeJavaScript('window.__mobile.revoked=false;window.__mobile.legacy=true');
        await pair();
        await wait(win,'document.body.innerText.includes("Check that Main supports this mobile client")');
        assert(await win.webContents.executeJavaScript('window.__mobile.stored.includes("synthetic-native-access-token")'));
        assert.equal(await win.webContents.executeJavaScript('window.__mobile.sockets.length'),1);
        await win.webContents.executeJavaScript('window.__mobile.legacy=false;document.querySelector(".connection-actions button.primary").click()');
        // A foreground revocation closes the socket; both ticket and session are denied.
        await wait(win,'window.__mobile.sockets[1]?.subscribed');
        await win.webContents.executeJavaScript('window.__mobile.revoked=true;window.__mobile.sockets[1].dispatchEvent(new Event("close"))');
        await wait(win,'window.__mobile.stored===null && !!document.querySelector("#phone-pairing")');
        assert.equal(await win.webContents.executeJavaScript('window.__mobile.sockets.length'),2);
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets.every(s=>s.closed)'));
        await win.webContents.executeJavaScript('window.__mobile.revoked=false;document.querySelector("#phone-pairing").value="Shadow-Phone/2 "+JSON.stringify({version:2,target:{kind:"iroh",endpointId:"a".repeat(64),addresses:["192.168.1.2:3999"]},code:"abcd".repeat(6),expiresAt:new Date(Date.now()+60000).toISOString()});document.querySelector("#phone-pairing").dispatchEvent(new Event("input"));document.querySelector("form").dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));');
        await wait(win,'window.__mobile.sockets[2]?.subscribed');
        assert(await win.webContents.executeJavaScript('window.__mobile.route && !window.__mobile.stored.includes("127.0.0.1")'));
        await win.webContents.executeJavaScript('document.querySelector(".mobile-menu-trigger").click()');
        await wait(win,'!!document.querySelector(".mobile-preferences-toggle")');
        await win.webContents.executeJavaScript('document.querySelector(".mobile-preferences-toggle").click();document.querySelector(".mobile-connection summary").click()');
        assert(await win.webContents.executeJavaScript('document.querySelector(".mobile-preferences-panel").scrollWidth <= document.querySelector(".mobile-preferences-panel").clientWidth'));
        await wait(win,'document.body.innerText.includes("Iroh · Direct")');
        await wait(win,'document.querySelector(".mobile-connection .mobile-updates input")?.checked');
        assert(!await win.webContents.executeJavaScript('document.body.innerText.includes("LAN HTTP")'));
        assert.deepEqual(await win.webContents.executeJavaScript('Array.from(document.querySelector("#mobile-keepalive").options,o=>Number(o.value))'),[0,30000,60000,300000,900000,1800000,3600000,7200000,-1]);
        assert.equal(await win.webContents.executeJavaScript('document.querySelector("#mobile-keepalive").value'), '1800000');
        const toggle = 'document.querySelector("#mobile-residency")';
        await wait(win,'!'+toggle+'.disabled');
        assert(await win.webContents.executeJavaScript('!window.__mobile.service && !'+toggle+'.checked'));
        await win.webContents.executeJavaScript('window.__mobile.denied=true;'+toggle+'.click()');
        await wait(win,'!!document.querySelector(".mobile-connection [role=alert]")');
        await win.webContents.executeJavaScript('window.__mobile.denied=false;'+toggle+'.click()');
        await wait(win,'window.__mobile.service===1800000 && '+toggle+'.checked');
        await win.webContents.executeJavaScript(toggle+'.click()');
        await wait(win,'!window.__mobile.service && !'+toggle+'.checked && !'+toggle+'.disabled');
        await win.webContents.executeJavaScript(toggle+'.click()');
        await wait(win,toggle+'.checked');
        await win.webContents.executeJavaScript('window.__mobile.service=0;window.__mobile.stopped()');
        await wait(win,'!'+toggle+'.checked');
        await win.webContents.executeJavaScript(toggle+'.click()');
        await wait(win,toggle+'.checked');
        const setLimit=ms=>win.webContents.executeJavaScript('var el=document.querySelector("#mobile-keepalive");el.value='+ms+';el.dispatchEvent(new Event("change"));localStorage.getItem("shadow.mobile.iroh.keepAliveMs")');
        assert.equal(await setLimit(900000),'900000');
        await wait(win,'window.__mobile.service===900000');
        // Ordinary Iroh resume retains both the live subscription and the workbench,
        // but neither the hidden chat nor its teleports may be used while unverified.
        await wait(win,'!!document.querySelector(".reference-composer")');
        await win.webContents.executeJavaScript(\`
          const m=window.__mobile;
          m.shell=document.querySelector('.app-shell');
          m.root=document.querySelector('#app').firstElementChild;
          m.editor=document.querySelector('.reference-composer');
          m.editor.textContent='unsent mobile draft';m.editor.dispatchEvent(new Event('input',{bubbles:true}));
          m.ticketCount=m.tickets.length;
          m.deferCheck=true;m.state({isActive:false});
          m.cover=document.querySelector('.mobile-resume');m.state({isActive:true});
        \`);
        await wait(win,'typeof window.__mobile.verify==="function"');
        assert(await win.webContents.executeJavaScript('window.__mobile.root.inert && getComputedStyle(window.__mobile.root).visibility==="hidden" && document.body.hasAttribute("data-mobile-chat-suspended")'));
        await wait(win,'window.__mobile.cover?.isConnected && getComputedStyle(window.__mobile.cover.querySelector("span")).opacity==="1"');
        assert(await win.webContents.executeJavaScript('!document.querySelector(".mobile-auth-shell") && window.__mobile.cover.offsetHeight===innerHeight && !document.body.innerText.includes("unsent mobile draft") && document.elementFromPoint(100,100).closest(".mobile-resume")!==null'));
        assert(await win.webContents.executeJavaScript('!window.__mobile.sockets[2].closed && window.__mobile.shell.isConnected'));
        await win.webContents.executeJavaScript('window.__mobile.deferCheck=false;window.__mobile.verify()');
        await wait(win,'!window.__mobile.root.inert && !document.body.hasAttribute("data-mobile-chat-suspended")');
        assert(await win.webContents.executeJavaScript('window.__mobile.shell.isConnected && window.__mobile.editor.isConnected && window.__mobile.editor.textContent==="unsent mobile draft"'));
        assert(await win.webContents.executeJavaScript('window.__mobile.tickets.length===window.__mobile.ticketCount && !window.__mobile.sockets[2].closed'));
        assert(await win.webContents.executeJavaScript('!window.__mobile.cover.isConnected'));
        assert.equal(await setLimit(0),'0');
        await wait(win,'!window.__mobile.service && '+toggle+'.disabled && !'+toggle+'.checked');
        assert(await win.webContents.executeJavaScript('!window.__mobile.sockets[2].closed'));
        await win.webContents.executeJavaScript('window.__mobile.state({isActive:false})');
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets[2].closed && !!document.querySelector(".mobile-resume")'));
        await win.webContents.executeJavaScript('window.__mobile.offline=true;window.__mobile.state({isActive:false});window.__mobile.state({isActive:true})');
        await wait(win,'document.body.innerText.includes("Retrying the encrypted connection automatically")');
        assert(await win.webContents.executeJavaScript('window.__mobile.root.inert && window.__mobile.shell.isConnected && window.__mobile.sockets[2].closed'));
        await win.webContents.executeJavaScript('window.__mobile.offline=false;window.dispatchEvent(new Event("online"))');
        await wait(win,'!window.__mobile.root.inert && window.__mobile.sockets[3]?.subscribed');
        assert(await win.webContents.executeJavaScript('window.__mobile.editor.isConnected && window.__mobile.editor.textContent==="unsent mobile draft"'));
        await win.webContents.executeJavaScript('window.__mobile.rotate=true;window.__mobile.state({isActive:false});window.__mobile.state({isActive:true})');
        await wait(win,'window.__mobile.origin.endsWith(":49402") && window.__mobile.sockets[4]?.subscribed');
        assert(await win.webContents.executeJavaScript('!window.__mobile.shell.isConnected && window.__mobile.sockets[3].closed'));
        await win.webContents.executeJavaScript('window.__mobile.state({isActive:false});window.__mobile.revoked=true;window.__mobile.state({isActive:true})');
        await wait(win,'window.__mobile.stored===null && !!document.querySelector("#phone-pairing")');
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets.every(s=>s.closed) && !document.querySelector(".app-shell")'));
        // Pair two independent computers, using the same loopback port and
        // same fixture bearer. Neither may retain the other's live workbench.
        const encrypted = name => win.webContents.executeJavaScript(\`
          (()=>{
            const name=\${JSON.stringify(name)};
            const details={version:2,target:{kind:'iroh',endpointId:name[0].repeat(64),addresses:['192.168.1.2:3999']},code:'abcd'.repeat(6),expiresAt:new Date(Date.now()+60000).toISOString()};
            for (const [id,value] of [['main-name',name],['phone-pairing','Shadow-Phone/2 '+JSON.stringify(details)]]) {
              const el=document.getElementById(id); el.value=value; el.dispatchEvent(new Event('input'));
            }
            document.querySelector('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
          })()
        \`);
        await win.webContents.executeJavaScript('window.__mobile.revoked=false;window.__mobile.rotate=false');
        await encrypted('a-home');
        await wait(win,'window.__mobile.sockets[5]?.subscribed');
        await win.webContents.executeJavaScript('document.querySelector(".mobile-menu-trigger").click()');
        await wait(win,'!!document.querySelector(".mobile-preferences-toggle")');
        await win.webContents.executeJavaScript('document.querySelector(".mobile-preferences-toggle").click();document.querySelector(".mobile-connection summary").click()');
        await wait(win,'document.querySelector(".main-picker")?.innerText.includes("a-home")');
        await win.webContents.executeJavaScript('document.querySelector(".picker-header button").click()');
        await wait(win,'!!document.querySelector("#phone-pairing") && !document.querySelector("#allow-lan-http") && window.__mobile.sockets[5].closed');
        await encrypted('b-office');
        await wait(win,'window.__mobile.sockets[6]?.subscribed');
        await win.webContents.executeJavaScript('window.__mobile.shell=document.querySelector(".app-shell");window.__mobile.local="a".repeat(64);window.__mobile.state({isActive:false});window.__mobile.state({isActive:true})');
        await wait(win,'window.__mobile.sockets[7]?.subscribed && window.__mobile.peer===window.__mobile.local');
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets[6].closed && !window.__mobile.shell.isConnected && ["a-home","b-office"].every(n=>window.__mobile.stored.includes(n))'));
        await win.webContents.executeJavaScript('window.__mobile.local=null;window.__mobile.state({isActive:false});window.__mobile.state({isActive:true})');
        await wait(win,'document.querySelector("#mobile-auth-title")?.innerText==="Choose a Main" && !window.__mobile.peer && window.__mobile.sockets[7].closed');
        assert(await win.webContents.executeJavaScript('window.__mobile.sockets.length===8 && !document.querySelector(".app-shell, #phone-pairing, .main-list [aria-current]")'));
        await win.webContents.executeJavaScript('[...document.querySelectorAll(".main-list button")].find(b=>b.textContent.includes("b-office")).click()');
        await wait(win,'window.__mobile.sockets[8]?.subscribed && window.__mobile.peer==="b".repeat(64)');
        await win.loadURL(process.env.MOBILE_FIXTURE_URL+'__mobile?admin=1');
        await wait(win,'document.body.innerText.includes("Phone listener is on")');
        await win.webContents.executeJavaScript('[...document.querySelectorAll("button")].find(b=>b.textContent.includes("Create phone pairing code")).click()');
        await wait(win,'!!document.querySelector("textarea")');
        const payload=await win.webContents.executeJavaScript('document.querySelector("textarea").value');
        assert.match(payload,/Shadow-Phone\\/1/);
        assert(payload.includes('http://192.168.1.10:3125')&&payload.includes('abcd-abcd'));
        for(const width of [390,1100]) {
          win.setSize(width,900);await new Promise(r=>setTimeout(r,200));
          assert.equal(await win.webContents.executeJavaScript('document.documentElement.scrollWidth>innerWidth'),false);
          require('node:fs').writeFileSync(require('node:path').join(process.env.MOBILE_SCREENSHOT_DIR,'phone-pairing-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
        }
        console.log('MOBILE_CLIENT_SMOKE_OK');
      }finally{win.destroy();app.quit()}
    }).catch(error=>{console.error(error);app.exit(1)});
  `)
  const screenshotDir = resolve(directory, 'phone-pairing-review')
  await mkdir(screenshotDir, { recursive: true })
  const env: NodeJS.ProcessEnv = { MOBILE_FIXTURE_URL: origin, MOBILE_SCREENSHOT_DIR: screenshotDir }
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
  const child = spawn(desktopRequire('electron') as string, [resolve(directory, 'main.cjs')], { cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 75_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /MOBILE_CLIENT_SMOKE_OK/)
})
