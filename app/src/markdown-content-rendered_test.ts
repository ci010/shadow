import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { compileTemplate, parse } from 'vue/compiler-sfc'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vue from '@vitejs/plugin-vue'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))

test('MarkdownContent caches long history while preserving reactive rendering and DOM attributes', {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}, async t => {
  const directory = resolve(root, '.test-artifacts', `markdown-content-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const { descriptor } = parse(await readFile(resolve(root, 'app/src/components/ChatTab.vue'), 'utf8'))
  const streamingMarkdown = descriptor.template!.content.match(/<MarkdownContent v-if="part\.text"[^>]+\/>/)?.[0]
  assert.ok(streamingMarkdown, 'Streaming responses must use the shared Markdown renderer')
  const compiledStream = compileTemplate({ source: streamingMarkdown, filename: 'StreamingMarkdown.vue', id: 'stream-markdown' })
  assert.deepEqual(compiledStream.errors, [])
  const script = `import {createApp,h,ref,reactive,nextTick} from 'vue';
import {render as renderStream} from '/streaming-markdown.js';
import {createMarkdown} from '/src/markdown.ts';
import {prepareMarkdownLanguage} from '/src/markdown-highlight.ts';
import {marked} from 'marked';
import DOMPurify from 'dompurify';
import MarkdownContent from '/src/components/MarkdownContent.vue';
import MessageCopyActions from '/src/components/MessageCopyActions.vue';
import {renderAnswerHtml} from '/src/answer-html.ts';
import {computed} from 'vue';
import {Virtualizer} from 'virtua/vue';
import {historyRevealRow,useProgressiveHistory} from '/src/progressive-history.ts';
import MessageHistoryRail from '/src/components/MessageHistoryRail.vue';
const check=(ok,message)=>{if(!ok)throw Error(message)};
try {
  let calls=0;
  let parentRenders=0;
  const suffix=ref('initial');
  const state=reactive({draft:'',messages:Array.from({length:100},(_,i)=>'message-'+i),className:'prose initial',title:'History',label:'history'});
  const renderContent=text=>{calls++;return '<p><strong>'+text+'</strong><em>'+suffix.value+'</em></p>'+renderAnswerHtml('<div data-md>**'+text+'**</div>')};
  const app=createApp({setup(){return ()=>{parentRenders++;return h('main',[
    h('textarea',{value:state.draft,onInput:event=>{state.draft=event.target.value}}),
    h('output',state.draft),
    ...state.messages.map((text,index)=>h(MarkdownContent,{key:index,text,renderContent,class:state.className,title:state.title,'data-message':index,'aria-label':state.label}))
  ])}}});
  app.mount('#app');
  await nextTick();
  const nodes=()=>Array.from(document.querySelectorAll('[data-message]'));
  check(nodes().length===100 && calls===100,'initial history must render exactly once per message: '+calls);
  check(nodes().every((node,index)=>node.tagName==='DIV' && node.classList.contains('prose') && node.classList.contains('initial') && node.title==='History' && node.getAttribute('aria-label')==='history' && node.querySelector('strong')?.textContent==='message-'+index),'initial HTML or attribute fallthrough incorrect');
  check(nodes()[0].querySelector('.answer-html')?.shadowRoot?.querySelector('strong')?.textContent==='message-0','answer-html directive not mounted');
  const firstParagraph=nodes()[0].querySelector('.markdown-body > p');
  check(getComputedStyle(firstParagraph).marginTop==='0px','Markdown wrapper must not reintroduce first-paragraph top spacing');
  const initialParentRenders=parentRenders;
  const textarea=document.querySelector('textarea');
  for(const value of ['a','ab','abc','abcd','long draft','']){
    textarea.value=value;textarea.dispatchEvent(new Event('input',{bubbles:true}));await nextTick();
    check(document.querySelector('output').textContent===value,'input did not update shared parent state');
    check(calls===100,'typing rerendered cached Markdown: '+calls);
  }
  check(parentRenders===initialParentRenders+6,'fixture did not rerender parent for each keystroke');
  state.messages[42]='updated-message';await nextTick();
  check(calls===101,'editing one message must render only that message: '+calls);
  check(nodes()[42].querySelector('p strong')?.textContent==='updated-message','edited HTML missing');
  check(nodes()[41].querySelector('p strong')?.textContent==='message-41','neighbor HTML changed');
  check(nodes()[42].querySelector('.answer-html')?.shadowRoot?.querySelector('strong')?.textContent==='updated-message','answer-html directive did not update');
  suffix.value='reactive-update';await nextTick();
  check(calls===201,'renderer reactive dependency must invalidate every cached result once: '+calls);
  check(nodes().every(node=>node.querySelector('em')?.textContent==='reactive-update'),'renderer dependency did not update DOM');
  state.className='prose refreshed';state.title='Updated history';state.label='updated-history';await nextTick();
  check(calls===201,'attribute-only changes must not rerender Markdown: '+calls);
  check(nodes().every(node=>node.classList.contains('prose') && node.classList.contains('refreshed') && !node.classList.contains('initial') && node.title==='Updated history' && node.getAttribute('aria-label')==='updated-history'),'attribute/class updates did not fall through');
  check(nodes()[42].querySelector('p strong')?.textContent==='updated-message','attribute update lost HTML');
  app.unmount();
  // Use the actual ChatTab streaming markup: waiting for ask must not leave raw Markdown.
  const live=reactive({get part(){return {text:this.streamContent}},streamContent:'**Regional prices**\\n\\n| Region | Cost |\\n| --- | --- |\\n| Tokyo | $11 |',renderMarkdown:text=>DOMPurify.sanitize(marked.parse(text))});
  const streamApp=createApp({components:{MarkdownContent},setup:()=>live,render:renderStream});
  streamApp.mount('#app');await nextTick();
  check(document.querySelector('#app strong')?.textContent==='Regional prices','streaming bold was rendered as plain text');
  check(document.querySelectorAll('#app table tbody tr').length===1,'streaming table missing while ask is pending');
  live.streamContent+='\\n| Singapore | $10 |';await nextTick();
  check(document.querySelectorAll('#app table tbody tr').length===2,'streaming table did not update');
  live.streamContent+='\\n\\n<script>window.unsafe=true</'+'script>';await nextTick();
  check(!document.querySelector('#app script') && !window.unsafe,'streaming Markdown bypassed sanitization');
  live.streamContent='';await nextTick();
  check(!document.querySelector('#app table'),'flushed streaming content remained mounted');
  streamApp.unmount();
  const writes=[];
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{writes.push(value)}}});
  const source=ref('first');
  let htmlCalls=0;
  const renderer=ref(text=>{htmlCalls++;return '<p>'+text+'</p>'});
  const copyApp=createApp({setup:()=>()=>h('main',[
    h(MarkdownContent,{text:source.value,renderContent:text=>'<pre><code>'+text+'&lt;tag&gt;\\n</code></pre>'}),
    h(MessageCopyActions,{text:source.value,renderContent:renderer.value})
  ])});
  copyApp.mount('#app');await nextTick();await nextTick();
  check(htmlCalls===0,'mount eagerly rendered HTML');
  const click=async selector=>{document.querySelector(selector).click();await new Promise(resolve=>setTimeout(resolve,0));await nextTick()};
  check(document.querySelectorAll('pre .code-copy button').length===1,'missing code copy action');
  check(getComputedStyle(document.querySelector('pre')).marginBottom==='0px','Markdown wrapper must not reintroduce last-block bottom spacing');
  await click('pre .code-copy button');
  check(writes.at(-1)==='first<tag>\\n','code copy must preserve raw text, not markup');
  await click('.message-copy-actions button');
  check(writes.at(-1)==='first','Markdown copy changed source');
  check(htmlCalls===0,'Markdown copy or tooltip label rendered HTML');
  await click('.message-copy-actions .copy-icon-control:last-child button');
  check(writes.at(-1)==='<p>first</p>','HTML copy did not use rendered HTML');
  check(htmlCalls===1,'HTML click must evaluate exactly once');
  source.value='second';await nextTick();await nextTick();
  check(document.querySelectorAll('pre .code-copy button').length===1,'code update duplicated copy action');
  await click('pre .code-copy button');
  check(writes.at(-1)==='second<tag>\\n','code copy stale after update');
  check(htmlCalls===1,'text change eagerly rendered HTML');
  source.value='long message '.repeat(10000);await nextTick();
  check(htmlCalls===1,'long message update eagerly rendered HTML');
  renderer.value=text=>{htmlCalls++;return '<article>'+text+'</article>'};await nextTick();
  check(htmlCalls===1,'renderer change eagerly rendered HTML');
  const htmlButton=document.querySelector('.message-copy-actions .copy-icon-control:last-child button');
  htmlButton.dispatchEvent(new PointerEvent('pointerenter',{bubbles:true,pointerType:'mouse'}));
  await new Promise(resolve=>setTimeout(resolve,200));await nextTick();
  check(htmlCalls===1,'hover rendered HTML');
  htmlButton.click();
  check(htmlCalls===2 && writes.at(-1)==='<article>'+source.value+'</article>','click must synchronously copy latest text and renderer once');
  await nextTick();
  copyApp.unmount();
  const beforeLongMount=htmlCalls;
  const longApp=createApp({setup:()=>()=>h(MessageCopyActions,{text:source.value,renderContent:renderer.value})});
  longApp.mount('#app');await nextTick();await nextTick();
  check(htmlCalls===beforeLongMount,'mounting long message rendered HTML');
  await click('.message-copy-actions .copy-icon-control:last-child button');
  check(htmlCalls===beforeLongMount+1,'long message click did not render exactly once');
  longApp.unmount();
  // A warm grammar must not make the initial 54-block render synchronous.
  const md=createMarkdown({math:false});
  await prepareMarkdownLanguage('js');
  const fence=i=>'~~~js\\nconst value'+i+' = "<img src=x onerror=bad()>";\\n~~~\\n';
  const message=ref(Array.from({length:54},(_,i)=>fence(i)).join('\\n'));
  let parses=0;
  const sanitize=text=>{parses++;return DOMPurify.sanitize(md.render(text))};
  const fenceApp=createApp({setup:()=>()=>h('main',{style:'height:100px;overflow:auto'},[
    h(MarkdownContent,{text:message.value,renderContent:sanitize})
  ])});
  fenceApp.mount('#app');await nextTick();await nextTick();
  const pres=()=>Array.from(document.querySelectorAll('#app pre'));
  check(pres().length===54 && !document.querySelector('pre.shiki'),'first render must contain plain fences');
  const first=pres()[0].querySelector('code');
  const initial=first.textContent;
  const selection=document.getSelection();selection.selectAllChildren(first);
  await click('pre .code-copy button');
  check(writes.at(-1)===initial && initial.includes('<img') && !document.querySelector('pre img'),'unsafe or lossy plain copy');
  selection.selectAllChildren(first);
  const waitFor=async(predicate,message)=>{for(let n=0;n<250;n++){if(predicate())return;await new Promise(r=>setTimeout(r,20))}throw Error(message)};
  await prepareMarkdownLanguage('python');
  await waitFor(()=>document.querySelector('pre.shiki'),'no visible worker highlights');
  check(parses===1 && !first.childElementCount && selection.getRangeAt(0).toString()===initial,'highlight disturbed selection or invalidated renderer');
  const last=pres().at(-1);
  check(!last.querySelector('span.sl-24292e') && !last.classList.contains('shiki'),'offscreen highlighter ran');
  selection.removeAllRanges();
  await waitFor(()=>first.querySelector('span'),'deselected fence did not resume');
  check(first.textContent===initial && !first.querySelector('img, [style], [onerror]'),'tokens changed escaped source');
  await click('pre .code-copy button');check(writes.at(-1)===initial,'highlight changed copy');
  const pane=document.querySelector('#app main');pane.scrollTop=pane.scrollHeight;
  await waitFor(()=>last.classList.contains('shiki'),'scroll did not activate last block');
  check(parses===1 && document.querySelectorAll('pre.shiki').length<20,'scroll highlighted entire history');
  message.value=fence(55);await nextTick();message.value=fence(56);await nextTick();
  await waitFor(()=>document.querySelector('pre.shiki'),'stream did not settle');
  check(pres().length===1 && pres()[0].querySelector('code').textContent.includes('value56') && parses===3,'stale stream tokens');
  const originalPost=Worker.prototype.postMessage;
  let stalled=false;
  Worker.prototype.postMessage=function(...args){
    if(args[0]?.text?.includes('value58')){stalled=true;return}
    return originalPost.apply(this,args);
  };
  try {
    message.value=fence(58);await nextTick();
    await waitFor(()=>stalled,'worker did not start the stale fence');
    message.value=fence(59);await nextTick();
    await waitFor(()=>document.querySelector('pre.shiki code')?.textContent.includes('value59'),'obsolete worker blocked visible code');
  } finally {Worker.prototype.postMessage=originalPost}
  message.value=fence(57);await nextTick();const detached=pres()[0];fenceApp.unmount();
  await new Promise(r=>setTimeout(r,160));check(!detached.classList.contains('shiki'),'unmounted timer painted');
  // Real MarkdownContent and rail: distant jumps mount only the destination.
  let progressiveCalls=0, progressive, retained=0;
  const onScroll=()=>{if(container.value.scrollTop!==retained){retained=container.value.scrollTop;progressive.scroll()}};
  const enabled=ref(true), following=ref(true), context=ref('a'), container=ref();
  const rows=ref(Array.from({length:200},(_,idx)=>({idx,key:'stable-'+idx,text:'**message '+idx+'**'})));
  const decisionAfter=computed(()=>new Map([[0,[[999,{}]]]]));
  const mounted=()=>Array.from(document.querySelectorAll('[data-history-row-key]')).map(node=>Number(node.dataset.msgIdx));
  const progressiveApp=createApp({setup(){
    progressive=useProgressiveHistory({rows:computed(()=>rows.value.map(row=>row)),key:row=>row.key,context:()=>context.value,
      active:()=>enabled.value,following:()=>following.value,navigation:()=>'',container:()=>container.value,
      commit:top=>{container.value.scrollTop=top==='bottom'?container.value.scrollHeight:top;retained=container.value.scrollTop},onSelection:()=>{},onPendingScroll:onScroll});
    const reveal=async(index,signal)=>{following.value=false;return progressive.reveal(historyRevealRow(index,rows.value,new Map(),decisionAfter.value)?.key ?? '',signal)};
    const render=text=>{progressiveCalls++;return DOMPurify.sanitize(marked.parse(text))};
    return ()=>h('main',[
      h('div',{ref:container,onScroll,style:'height:100px;overflow:auto;overflow-anchor:none'},[h('div',{class:'chat-message-list'},[
        h(Virtualizer,{ref:progressive.virtualizer,data:rows.value,scrollRef:container.value,itemSize:40,bufferSize:120,shift:progressive.shift.value,
          keepMounted:progressive.keepMounted.value,onResize:progressive.resize},({item:row})=>
          h('div',{key:row.key,'data-msg-idx':row.idx,'data-history-row-key':row.key},[
            h(MarkdownContent,{text:row.text,renderContent:render,style:'display:block;height:40px;overflow:hidden'}),
            ...(decisionAfter.value.has(row.idx)?[h('article',{class:'yield-decision','data-msg-idx':999},'External decision')]:[])
          ]))])]),
      h(MessageHistoryRail,{entries:[{index:999,kind:'decision',label:'Decision',source:'User',preview:'External',timestamp:'2026-01-01T00:00:00Z'}],container:container.value,active:enabled.value,reveal})
    ])
  }});
  progressiveApp.mount('#app');await waitFor(()=>mounted().includes(199),'tail not mounted');
  check(mounted().at(-1)===199 && progressiveCalls<20,'initial Markdown work is bounded');
  const initialCalls=progressiveCalls;
  rows.value[199].text='**live update**<img src="data:," onerror="window.unsafe=true">';await nextTick();await nextTick();
  check(progressiveCalls===initialCalls+1 && !document.querySelector('[onerror]') && !window.unsafe,'streaming rerendered neighbors or bypassed sanitizer');
  const nativeMatchMedia=window.matchMedia.bind(window);
  window.matchMedia=query=>{const result=nativeMatchMedia(query);if(query.includes('prefers-reduced-motion'))Object.defineProperty(result,'matches',{value:true});return result};
  document.querySelector('.history-marker').click();
  await waitFor(()=>document.querySelector('.yield-decision') && !mounted().includes(199) && container.value.scrollTop>0,'rail failed to navigate');
  await new Promise(requestAnimationFrame);await nextTick();
  const decisionNode=document.querySelector('.yield-decision[data-msg-idx="999"]');
  check(decisionNode && !mounted().includes(199) && progressiveCalls<40,'rail rendered intervening history or missed the decision');
  check(Math.abs(decisionNode.getBoundingClientRect().top-container.value.getBoundingClientRect().top)<1,'decision rail did not locate its card');
  const cancelled=progressive.reveal('stable-199');enabled.value=false;
  check(!await cancelled && !mounted().includes(199),'hidden pane completed a stale reveal');
  enabled.value=true;following.value=true;await waitFor(()=>mounted().includes(199),'missing tail on resume');
  check(!mounted().includes(0) && mounted().includes(199),'resumed tail retained old rows');
  // Pin independent interaction islands across a real shift and distant scroll.
  following.value=false;
  const rowAt=i=>document.querySelector('[data-history-row-key="stable-'+i+'"]');
  const focused=rowAt(197),playing=rowAt(198),selected=rowAt(199);
  focused.tabIndex=0;focused.focus({preventScroll:true});
  const audio=document.createElement('audio');playing.append(audio);
  let paused=false;Object.defineProperty(audio,'paused',{get:()=>paused});audio.dispatchEvent(new Event('play'));
  selection.selectAllChildren(selected.querySelector('strong'));
  await waitFor(()=>progressive.keepMounted.value.length===3,'interaction rows not pinned');
  rows.value.unshift({idx:-1,key:'older',text:'older'});
  await nextTick();
  check(rowAt(197)===focused && rowAt(198)===playing && rowAt(199)===selected,'prepend remounted pinned wrappers');
  container.value.scrollTop=0;
  await waitFor(()=>mounted().includes(-1),'no head after jump');
  check(document.activeElement===focused && audio.isConnected && selection.toString()==='live update' && mounted().length<20,'lost interaction or retained intervening rows');
  selection.removeAllRanges();focused.blur();paused=true;audio.dispatchEvent(new Event('pause'));
  await waitFor(()=>!rowAt(197)&&!rowAt(198)&&!rowAt(199),'released islands still mounted');
  progressiveApp.unmount();await nextTick();
  window.result='MARKDOWN_CONTENT_OK';
} catch(error) {window.result=error.stack || String(error)}
`
  const server = await createServer({
    configFile: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'marked', 'dompurify', 'katex', 'vue-i18n'] },
    plugins: [{
      name: 'markdown-content-fixture',
      resolveId: id => id === '/markdown-content-fixture.ts' ? '\0markdown-content-fixture' : id === '/streaming-markdown.js' ? '\0streaming-markdown' : undefined,
      load: id => id === '\0markdown-content-fixture' ? script : id === '\0streaming-markdown' ? compiledStream.code : undefined,
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url !== '/__markdown-content') return next()
          response.setHeader('Content-Type', 'text/html')
          response.end('<!doctype html><html><body><div id="app"></div><script>window.onerror=m=>window.result=String(m)</script><script type="module" src="/markdown-content-fixture.ts"></script></body></html>')
        })
      },
    }, vue()],
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  t.after(() => server.close())
  const url = server.resolvedUrls!.local[0] + '__markdown-content'
  await writeFile(resolve(directory, 'main.cjs'), `const {app,BrowserWindow}=require('electron');app.setPath('userData',require('node:path').join(__dirname,'profile'));app.whenReady().then(async()=>{try{const w=new BrowserWindow({show:false,webPreferences:{sandbox:true}});await w.loadURL(${JSON.stringify(url)});let result;for(let i=0;i<200;i++){result=await w.webContents.executeJavaScript('window.result');if(result)break;await new Promise(r=>setTimeout(r,50));}if(result!=='MARKDOWN_CONTENT_OK')throw Error(result||'fixture timed out');console.log(result);app.exit(0)}catch(e){console.error(e);app.exit(1)}});`)
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR']) {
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
  assert.match(output, /MARKDOWN_CONTENT_OK/)
})
