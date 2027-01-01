import { componentStyles } from '../testing/component-style-test-helper.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { type TestContext } from 'node:test'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { compileStyle, compileTemplate, parse } from 'vue/compiler-sfc'
import ts from 'typescript'

const root = fileURLToPath(new URL('../..', import.meta.url))
const desktopRequire = createRequire(new URL('../../desktop/package.json', import.meta.url))
const { build } = desktopRequire('esbuild') as typeof import('esbuild')

const renderedOptions = {
  timeout: 90_000,
  skip: process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? 'Electron requires a display server.' : false,
}
test('conversation presentation and compacted history render across themes and viewport sizes', renderedOptions, t => renderConversation(t))
test('event-triggered user answers stay visible in live and restored conversations', renderedOptions, t => renderConversation(t, 'response-audience'))
test('system events preserve hierarchy, navigation and metadata across themes and viewport sizes', renderedOptions, t => renderConversation(t, 'events'))
test('admin progress and outgoing message links navigate from the embedded primary pane', renderedOptions, t => renderConversation(t, 'admin-navigation'))
test('received and outgoing session messages have explicit English and Chinese direction at desktop and mobile widths', renderedOptions, t => renderConversation(t, 'message-direction'))
test('session exchanges use fixed-height preview cards with accessible animated expansion', renderedOptions, t => renderConversation(t, 'session-exchanges'))
test('blocking and parallel call labels react to mode and locale changes', renderedOptions, t => renderConversation(t, 'call-labels'))
test('call and task responses share five-line faded preview cards and the tool rail width', renderedOptions, t => renderConversation(t, 'response-cards'))
test('wide asymmetric conversation keeps users right and AI cards full-width across themes and desktop/mobile', renderedOptions, t => renderConversation(t, 'reading-layout'))

test('inline Ask cards render Markdown, route each control, and retain inert answers in the conversation', renderedOptions, t => renderConversation(t, 'inline-ask'))

async function renderConversation(t: TestContext, scenario: 'presentation' | 'response-audience' | 'events' | 'admin-navigation' | 'message-direction' | 'session-exchanges' | 'call-labels' | 'response-cards' | 'reading-layout' | 'inline-ask' = 'presentation') {
  const directory = resolve(root, '.test-artifacts', `conversation-${randomUUID()}`)
  await mkdir(directory, { recursive: true })
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 }))
  const { descriptor } = parse(readFileSync(resolve(root, 'app', 'src', 'components', 'ChatTab.vue'), 'utf8'))
  // Exercise every presentation branch in this fixture. The timeline suite
  // mounts the real scrollport and Virtualizer separately.
  const template = descriptor.template!.content.replaceAll('\r\n', '\n')
    .replace(/<Virtualizer\b[^>]*>\s*<HistoryRow ([^>]*)>\s*<div /, '<div v-for="{ msg, idx } in presentationRows" $1 ')
    .replace(/<\/HistoryRow>\s*<\/Virtualizer>/, '')
  const start = template.indexOf('<div v-for="{ msg, idx } in presentationRows"')
  const end = template.indexOf('<IoRequestCard v-for="run in ioAfter.get(-1)"')
  assert(start >= 0 && end > start)
  // This isolated history fixture omits the preceding mobile saved-preview branch.
  const skeleton = template.match(/<ConversationSkeleton[\s\S]*?\/>/)?.[0].replace('v-else-if=', 'v-if=')
  assert.ok(skeleton, 'Use the actual loading condition and activity binding')
  const continuityStart = template.search(/<details\b[^>]*?v-if="[^"]*unlinkedExecutions\.length"/)
  assert(continuityStart >= 0 && continuityStart < start)
  const segmentNavigation = template.match(/<SegmentNavigation[\s\S]*?<\/SegmentNavigation>/)?.[0].replace(/<ConversationHistoryMenu[\s\S]*?\/>/, '')
  assert.ok(segmentNavigation)
  const compiled = compileTemplate({
    source: `<div :class="{ 'mobile-chat': mobileLayout }">
      <div v-if="compactionFixture" class="conversation-heading-row"><SessionHeading :api-base="apiBase" :session-id="activeSessionId"
        name="Daily preliminary review" project-name="Default" :topic="headingTopic" :physical-id="viewingPhysicalId"
        :revision="0" :active="true" :can-rename="true" />${segmentNavigation}</div>
      <div class="chat-history" :style="readingLayout ? {height:'calc(100vh - 160px)'} : undefined">
      <div :class="readingLayout ? 'chat-messages' : undefined" :style="readingLayout ? undefined : {display:'contents'}">
      <div class="chat-message-list">${skeleton}${template.slice(continuityStart, end)}
      <div class="fixture-stages"><SessionActivity v-for="stage in ['idle', 'llm', 'tool', 'waiting', 'completed', 'failed']" :key="stage" :stage="stage" /></div>
      </div></div></div>
      <div v-if="readingLayout" class="chat-composer"><div class="composer-box"><div class="composer-input"><textarea aria-label="Message" placeholder="Message..." /></div></div></div>
      </div>`,
    filename: 'ConversationRows.vue', id: 'data-v-fixture', scoped: true,
  })
  assert.deepEqual(compiled.errors, [])
  const styles = compileStyle({
    source: componentStyles(descriptor),
    filename: 'ConversationRows.vue', id: 'data-v-fixture', scoped: true,
  })
  assert.deepEqual(styles.errors, [])
  const server = await createServer({
    configFile: false, root: resolve(root, 'app'), logLevel: 'error', cacheDir: resolve(directory, 'vite-cache'),
    optimizeDeps: { noDiscovery: true, include: ['vue', 'vue-router', 'vue-i18n', 'dompurify', 'zod', 'marked'] },
    plugins: [vue(), UnoCSS({ configFile: resolve(root, 'app', 'unocss.config.ts') }), {
      name: 'synthetic-conversation', enforce: 'pre',
      resolveId(id) {
        if (['/conversation-fixture.ts', '/conversation-rows.js', '/conversation-style.css'].includes(id)) return `\0${id}`
        if (id.endsWith('/open-file-viewer-sdk') || id.endsWith('/open-file-viewer-sdk.ts')) return '\0unused-rich-file-sdk'
      },
      load(id) {
        if (id === '\0unused-rich-file-sdk') return 'export function mountFileViewer(){throw Error("Rich file SDK outside fixture scope")}'
        if (id === '\0/conversation-rows.js') return ts.transpileModule(compiled.code, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        }).outputText
        if (id === '\0/conversation-style.css') return styles.code
        if (id !== '\0/conversation-fixture.ts') return
        return `import 'uno.css'; import '/src/styles.css'; import '/conversation-style.css';
          import { createApp, computed, reactive, toRefs } from 'vue';
          import { i18n, t, formatNumber } from '/src/i18n.ts';
          window.__setConversationLocale = locale => { i18n.global.locale.value = locale };
          import DOMPurify from 'dompurify'; import { marked } from 'marked';
          import MessageAction from '/src/components/MessageAction.vue';
          import ExecutionMessage from '/src/components/ExecutionMessage.vue';
          import ConversationEvent from '/src/components/ConversationEvent.vue';
          import ConversationSkeleton from '/src/components/ConversationSkeleton.vue';
          import ToolActivityGroup from '/src/components/ToolActivityGroup.vue';
          import ReasoningItem from '/src/components/ReasoningItem.vue';
          import InputQuestion from '/src/components/InputQuestion.vue';
          import { inlineInputQuestions } from '/src/input-history.ts';
          import { inlineAskRounds } from '/src/inline-ask-history.ts';
          import { historyPresentationRows } from '/src/progressive-history.ts';
          import MarkdownContent from '/src/components/MarkdownContent.vue';
          import InlineAskRound from '/src/components/InlineAskRound.vue';
          import SessionMessageDisclosure from '/src/components/SessionMessageDisclosure.vue';
          import MessageTimestamp from '/src/components/MessageTimestamp.vue';
          import SessionActivity from '/src/components/SessionActivity.vue';
          import SessionHeading from '/src/components/SessionHeading.vue';
          import SegmentNavigation from '/src/components/SegmentNavigation.vue';
          import ConversationSummary from '/src/components/ConversationSummary.vue';
          import { inlineMessageActions } from '/src/message-actions.ts';
          import { backgroundProcess, groupToolActivity } from '/src/tool-activity.ts';
          import { messageAttachments } from '/src/message-attachments.ts';
          import { sessionMessageTitle, sessionMessageSourceLabel } from '/src/message-author.ts';
          import { useConversationNavigation } from '/src/composables/useConversationNavigation.ts';
          import { render } from '/conversation-rows.js';
          const state = reactive({ loadingHistory:true, messages:[], visible:true, conversationDocumentVisible:true,
            replyReadTarget:() => undefined,
            readingLayout:false, mobileLayout:false,
            activePanel:'conversation', route:{name:'chat'}, viewingPhysicalId:null, activeSessionId:'web:owner',
            streaming:false, streamPhase:undefined, streamContent:'', streamMedia:[], streamTimestamp:null, streamResponseContext:undefined, isDirectChat:true, requestBusy:false, currentRecovery:null,
            embedded:false, enableChildPane:false, navigation:[], apiBase:location.origin, decisionRecords:[], decisionRecordError:'', installation:{uiScopes:[]},
            compactionFixture:false, previousPhysicalId:null, unlinkedExecutions:[], childSessionId:null,
            inlineAsk:null, inlineDraft:null, submissionBusy:false, pastingFiles:false, pickingContext:false, imageEditsBusy: new Set(),
            yieldQuestion:null, runResult:null, currentWorkdir:undefined, timelineBoundaries:new Map(),
            executionFixtures:{11:{mode:'task',label:'Compile and finish native helper',agentType:'sub',
              sessionId:'web:peer',stage:'completed',blocked:false,arguments:'{"mode":"task"}',receipt:'Task completed.'}},
            headingTopic:{ title:'Daily preliminary review', goal:'Preserve independently verifiable review results.',
              scope:'Review the current theme and brand kit.\\nDocument changes since the previous review.',
              nonGoals:'Do not publish or change the source materials.' } });
          const samples = [
            { role:'user', content:'Please ask the reviewer to check the changes.' },
            { role:'user', content:'I will review the changes and send feedback shortly.',
              sessionSource:{ id:'web:peer', intent:'acknowledgement' } },
            { role:'assistant', event:'tool_call', content:'', toolCallId:'send',
              toolCall:{ name:'message', arguments:{ sessionId:'web:peer', content:'Please review **the changes**.\\n\\n' + 'LongContent'.repeat(18) } } },
            { role:'tool', event:'tool_result', toolCallId:'send', content:'Message sent to web:peer. Queued for a response.' },
            { role:'assistant', event:'tool_call', content:'', toolCallId:'read',
              toolCall:{ name:'read', arguments:{ path:'file.ts' } } },
            { role:'tool', event:'tool_result', toolCallId:'read', content:'File contents' },
            { role:'assistant', content:'Review complete. The changes preserve existing behavior.', reasoningText:'Checking the affected paths.' },
            { role:'assistant', event:'tool_call', content:'', toolCallId:'decision',
              toolCall:{ name:'ask', arguments:{question:'Increase the experiment budget?',options:['Six runs','Four runs'],default_option:'Four runs'} } },
            { role:'tool', event:'tool_result', toolCallId:'decision',
              content:JSON.stringify({requestId:'budget',option:'Four runs',answeredBy:'timeout',answeredAt:'2026-09-21T10:00:00Z'}) },
            { role:'assistant', content:'The background review failed. The original changes are untouched.',
              responseContext:{version:1,turnId:'background-turn',responseId:'background-response',userInvolved:false,
                source:{kind:'event',eventId:'review-failed',type:'subagent-failed',source:'Reviewer',status:'failed'}} },
            { role:'user', isSystemEvent:true, eventMeta:{ type:'subagent-failed', source:'Reviewer',
              attrs:{type:'subagent-failed',mode:'task','source-session-id':'web:peer'} },
              content:'## terminated', timestamp:'2026-09-21T10:01:00Z' },
            { role:'assistant', event:'tool_call', content:'', toolCallId:'delegate',
              toolCall:{name:'subagent',arguments:{mode:'task',description:'Compile and finish native helper'}} },
            { role:'tool', event:'tool_result', toolCallId:'delegate', content:'Task completed.' },
            { role:'user', isSystemEvent:true, eventMeta:{type:'work-realignment',source:'work-contract',
              attrs:{type:'work-realignment','event-id':'work:fixture',source:'work-contract'}},
              content:'Work work:fixture changed. Read its current context and assignment; stop obsolete actions. Only its current executor may adopt and resume. No permission or acceptance is implied.\\n' +
                JSON.stringify({key:'work:fixture',revision:1,assignee:'web:chat-' + 'long-session-id-'.repeat(8)}) },
          ];
          Object.assign(window, { __conversationFixture:state, __showConversation:() => { state.messages = samples; state.loadingHistory = false } });
          window.__showResponses = () => {
            const content = '## Review outcome\\n\\nA **verified** result with \`inline code\`.\\n\\n' +
              '- First finding\\n- Second finding\\n\\n\`\`\`ts\\nconst result = 1\\n\`\`\`\\n\\n' + 'Detailed evidence remains available. '.repeat(40);
            state.loadingHistory = false; state.navigation = [];
            state.executionFixtures = {
              0:{mode:'call',label:'Context review',sessionId:'web:peer',stage:'completed',blocked:false,output:content,arguments:'{"mode":"call"}',receipt:'Completed'},
              1:{mode:'task',label:'Task failure with partial work',sessionId:'web:peer',stage:'failed',blocked:false,output:content,partialWork:'Partial work is not a successful result.',arguments:'{"mode":"task"}',receipt:'Failed'},
            };
            state.messages = [
              {role:'assistant',event:'tool_call',content:'',toolCallId:'call-response'},
              {role:'assistant',event:'tool_call',content:'',toolCallId:'task-failure'},
              {role:'user',isSystemEvent:true,content,eventMeta:{type:'subagent-complete',source:'subagent',
                attrs:{mode:'task','event-id':'task-result','source-session-id':'web:peer'}}},
              {role:'user',isSystemEvent:true,content,eventMeta:{type:'subagent-cancelled',source:'legacy worker',
                attrs:{mode:'call','event-id':'legacy-result'}}},
              {role:'assistant',content},
              {role:'assistant',event:'tool_call',content:'',toolCallId:'ordinary-read',toolCall:{name:'read',arguments:{path:'file.ts'}}},
              {role:'tool',event:'tool_result',toolCallId:'ordinary-read',content:'File contents'},
            ];
          };
          window.__showReadingLayout = () => {
            window.__showConversation();
            const content = '## Review outcome\\n\\n' + 'The response fills the shared reading rail. '.repeat(16) +
              '\\n\\nFirst source line.\\nSecond source line.\\n\\n- Preserve **Markdown** and \`inline code\`.\\n\\n\`\`\`ts\\nconst evidence = "' + '0123456789'.repeat(120) + '"\\n\`\`\`';
            state.readingLayout = true;
            state.executionFixtures = {5:{mode:'call',label:'Review result',sessionId:'web:peer',stage:'completed',blocked:false,
              output:content,arguments:'{"mode":"call"}',receipt:'Completed'}};
            state.messages = [
              {role:'user',content:'Please review.'},
              {role:'user',content:'Please review this evidence carefully. '.repeat(12)},
              {role:'user',content,sessionSource:{id:'web:peer',intent:'handoff'}},
              {role:'assistant',event:'tool_call',content:'',toolCallId:'send',
                toolCall:{name:'message',arguments:{sessionId:'web:peer',content}}},
              {role:'tool',event:'tool_result',toolCallId:'send',content:'Message sent to web:peer. Queued for a response.'},
              {role:'assistant',event:'tool_call',content:'',toolCallId:'call-result'},
              {role:'user',isSystemEvent:true,content,timestamp:'2026-10-08T08:30:00Z',
                eventMeta:{type:'subagent-complete',source:'subagent',attrs:{mode:'task','event-id':'reading-task','source-session-id':'web:peer'}}},
              {role:'assistant',content},
              {role:'assistant',event:'tool_call',content:'',toolCallId:'read',
                toolCall:{name:'read',arguments:{path:'file.ts'}}},
              {role:'tool',event:'tool_result',toolCallId:'read',content:'File contents'},
              {role:'user',isSummary:true,content},
            ];
          };
          window.__showEvents = () => {
            Object.assign(state, { compactionFixture:false, previousPhysicalId:null, unlinkedExecutions:[],
              viewingPhysicalId:null, decisionRecords:[], navigation:[], childSessionId:null, embedded:false });
            state.messages = [
              {role:'user',isSystemEvent:true,timestamp:'2026-09-16T12:34:05Z',
                eventMeta:{type:'agent-start',source:'cron',attrs:{type:'agent-start',source:'cron','event-id':'start:fixture',
                  'source-session-id':'web:peer','source-label':'Encapsulate recurring complexity into a skill, tool/CLI, or dedicated agent.'}},
                content:'Encapsulate: read the event log and referenced wiki items.\\n\\nPreserve recurring complexity as a skill, tool/CLI, or dedicated agent.'},
              {role:'user',isSystemEvent:true,timestamp:'2026-09-16T12:35:05Z',
                eventMeta:{type:'subagent-complete',source:'subagent',attrs:{type:'subagent-complete',mode:'task',
                  'event-id':'complete:fixture','source-session-id':'web:peer','source-label':'Review recurring complexity'}},
                content:'The execution completed. Its learning outcome still requires a verified receipt.'},
              {role:'user',isSystemEvent:true,timestamp:'2026-09-16T12:36:05Z',
                eventMeta:{type:'subagent-failed',source:'subagent',attrs:{type:'subagent-failed',mode:'call',
                  'event-id':'failed:fixture','source-session-id':'web:peer','source-label':'Verify the referenced wiki items'}},
                content:'The execution failed. No verified learning outcome is available.'},
              {role:'user',isSystemEvent:true,
                eventMeta:{type:'subagent-cancelled',source:'subagent',attrs:{type:'subagent-cancelled',mode:'task','event-id':'cancelled:fixture'}},
                content:'The execution was cancelled before it finished.'},
              {role:'user',isSystemEvent:true,
                eventMeta:{type:'subagent-complete',source:'legacy worker',attrs:{type:'subagent-complete','event-id':'legacy:fixture'}},
                content:'This historical completion has no linked execution.'},
              {role:'user',isSystemEvent:true,
                eventMeta:{type:'external-notification',source:'external-' + 'long-source-'.repeat(20),
                  attrs:{title:'External notification / ' + 'LongTitle'.repeat(24),'event-id':'external:fixture',
                    ['long-metadata-key-'.repeat(8)]:'unbroken-identifier-'.repeat(40)}},
                content:'Reference: ' + 'LongReference'.repeat(40)},
              {role:'user',isSystemEvent:true,
                eventMeta:{type:'exec-complete',source:'exec',attrs:{title:'exec: pnpm lint',
                  'event-id':'own-background:fixture','source-session-id':'web:owner'}},
                content:'(no output, exit code 0)'},
              {role:'user',isSystemEvent:true,
                eventMeta:{type:'subagent-complete',source:'subagent',attrs:{type:'subagent-complete',
                  'event-id':'own-completion:fixture','source-session-id':'web:owner'}},
                content:'Own completion remains readable.'},
              {role:'user',isSystemEvent:true,
                eventMeta:{type:'exec-complete',source:'exec',attrs:{title:'exec: pnpm lint',
                  'event-id':'peer-background:fixture','source-session-id':'web:peer'}},
                content:'Peer background task finished.'},
            ];
          };
          window.__showCompaction = () => {
            state.compactionFixture = true; state.previousPhysicalId = 'previous-segment'; state.streaming = false;
            state.decisionRecords = []; state.decisionRecordError = ''; state.embedded = false; state.navigation = [];
            state.messages = [{role:'user', isSummary:true, content:'## Previous Conversation Summary\\n\\n' +
              'Earlier context is preserved for this conversation.\\n\\n### Review outcome\\n\\n' +
              '- Review of the theme is complete.\\n- Follow-up findings remain available in the execution traces.\\n\\n' +
              '### Reference\\n\\n' + 'LongReference'.repeat(35)}];
            state.unlinkedExecutions = [
              {sessionId:'web:peer',label:'Theme preliminary review with a deliberately long execution title'},
              {sessionId:'web:peer-2',label:'Verify the review deliverables and scope'},
              {sessionId:'web:peer-3',label:'Brand kit review / ' + 'UnbrokenTitle'.repeat(24)},
            ];
          };
          window.__showInlineAsk = (phase, single = false, sample = undefined) => {
            state.readingLayout = true;
            const first = { content:'**Which source?**', options:['First source','Alternative'] };
            const questions = sample ?? (single ? [first] : [first, {content:'Which output?',options:['Brief summary','Full notes']}]);
            const id = 'inline-fixture';
            const timestamp = '2026-10-12T10:00:00Z';
            const call = { role:'assistant', event:'tool_call', content:'', toolCallId:'round-call', timestamp,
              toolCall:{ name:'ask', arguments:single ? first : {questions} } };
            const answers = [{option:questions[0].options[0]}, {text:'<img src=x onerror=alert(1)> User-written answer'}];
            state.messages = phase === 'unlinked' ? [] : [call];
            state.loadingHistory = false; state.executionFixtures = {}; state.navigation = [];
            state.inlineAsk = phase === 'history' ? null : { kind:'input', id, question:questions[0].content, questions, deadline:null,
              sessionId:state.activeSessionId, recipient:{kind:'user',sessionId:state.activeSessionId},
              origin:{physicalId:'owner-0',toolCallId:'round-call'}, createdAt:timestamp };
            state.inlineDraft = phase === 'history' ? null : { answers:questions.map(() => undefined) };
            if (phase === 'history') state.messages.push({role:'tool',event:'tool_result',toolCallId:'round-call',content:JSON.stringify({
              requestId:id, text:'recorded', answeredBy:'user', answeredAt:timestamp, answers:answers.slice(0,questions.length) })});
          };
          const empty = { render:() => null };
          createApp({
            __scopeId:'data-v-fixture',
            components:{ InlineAskRound, MarkdownContent, ReasoningItem, MessageAction, ConversationSkeleton, ToolActivityGroup, MessageTimestamp, SessionActivity, InputQuestion, SessionMessageDisclosure,
              SessionHeading, SegmentNavigation, ConversationSummary, ExecutionMessage, ConversationEvent, CommandResult:empty,
              MessageAttachments:empty, IoRequestCard:empty },
            render,
            setup() {
              const sessions = [{ sessionId:'web:peer', label:'Reviewer with a deliberately long name', mode:'session' }];
              const messageActions = computed(() => inlineMessageActions(state.messages, sessions));
              const inputQuestions = computed(() => inlineInputQuestions(state.messages));
              const askRounds = computed(() => inlineAskRounds(state.messages, state.inlineAsk));
              const displayMessages = computed(() => state.messages.map(msg => ({ ...msg, attachmentBody:messageAttachments(msg.content) })));
              const inlineExecutions = computed(() => ({entries:new Map(Object.entries(state.executionFixtures).map(([index, value]) => [Number(index), value]))}));
              const toolActivity = computed(() => groupToolActivity(state.messages, new Set([...messageActions.value.excluded,
                ...inputQuestions.value.excluded, ...askRounds.value.excluded, ...Object.keys(state.executionFixtures).map(Number), 12])));
              const mountedHistoryRows = computed(() => historyPresentationRows(displayMessages.value, {
                groups:toolActivity.value, entries:[inlineExecutions.value.entries, messageActions.value.entries, inputQuestions.value.entries, askRounds.value.entries],
                after:[], boundaries:state.timelineBoundaries,
              }));
              const nav = useConversationNavigation({
                props:{ managed:true, get embedded() { return state.embedded }, get enableChildPane() { return state.enableChildPane },
                  sessionId:'web:owner', projectId:'fixture' },
                router:{replace(){}}, emit:(event, id) => state.navigation.push({event,id}),
                sessions:() => sessions, reset(){}, refresh(){}, mounted:() => true, newDraft(){},
              });
              return { ...toRefs(state), t, formatNumber, messageActions, inputQuestions, SessionMessageDisclosure,
                backgroundProcess, displayMessages, presentationRows:mountedHistoryRows, toolDisclosure:()=>undefined, historyRowKey:({idx}) => String(idx), inlineExecutions, toolActivity,
                liveGroup:()=>false, latestActiveGroup:()=>false, runningGroup:()=>false, followUpOptions:msg=>msg.options, chatRouteActive:true,
                ioAfter:new Map(), expandedThinking:new Set(), setThinkingExpanded(){},
                askRounds, canEditAskRound:round => round.status === 'waiting-user' && round.requestId === state.inlineAsk?.id,
                domId:key => key, yieldDeadlineText:() => '',
                chooseInlineOption(id, index, option) {
                  state.navigation.push({id,index,option}); state.inlineDraft.answers[index] = {option};
                },
                focusInlineQuestion(id, index) { state.navigation.push({id,index,custom:true}); state.inlineDraft.focused = index; },
                submitStagedInlineAnswers(id) { state.navigation.push({id,answers:state.inlineDraft.answers.map(answer => ({ ...answer }))}); },
                inspectExecution:nav.inspectExecution, sourceForEvent:meta => meta.attrs['source-session-id'] ? ({
                  ...sessions[0],sessionId:meta.attrs['source-session-id'],
                  mode:meta.type === 'exec-complete' || meta.attrs['source-session-id'] === 'web:owner' ? 'session' : 'task',
                  label:meta.attrs['source-label'] || sessions[0].label,
                }) : undefined,
                eventSourceSession:meta => meta.attrs['source-session-id'], clearSelection(){}, openImagePreview(image){ state.navigation.push({preview:image.src}) }, refreshDecisionRecords(){}, sessionMessageTitle, sessionMessageSourceLabel, allSessions:sessions,
                viewPreviousSegment(){ state.viewingPhysicalId = state.previousPhysicalId },
                goBackToCurrentSegment(){ state.viewingPhysicalId = null },
                viewNextSegment(){ state.viewingPhysicalId = null },
                renderMarkdown:text => DOMPurify.sanitize(marked.parse(text, {breaks:true})), isErrorMessage:() => false };
            },
          }).use(i18n).mount('#app');`
      },
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url?.startsWith('/api/media?')) {
            const params = new URL(request.url, 'http://fixture').searchParams
            if (params.get('sessionId') !== 'web:owner' || params.has('chatId') || !/^uploads\/[abcd]\.png$/.test(params.get('path') ?? '')) {
              response.statusCode = 404; response.end(); return
            }
            response.setHeader('Content-Type', 'image/png')
            response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2QAAAAASUVORK5CYII=', 'base64'))
            return
          }
          const details = request.url?.match(/^\/api\/sessions\/([^/]+)\/details(?:\?|$)/)
          if (details) {
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify({
              sessionId: decodeURIComponent(details[1]), name: null,
              workdir: { kind: 'local', displayPath: 'C:\\synthetic\\review' },
              usage: null, usageScope: 'session', context: { usedTokens: 2400, windowTokens: 100000 },
            }))
            return
          }
          if (request.url?.startsWith('/api/sessions/web%3Aowner/decisions')) {
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify(request.url.includes('/reviews') ? { reviews: [] } : { records: [{
              request: { id: 'budget', sessionId: 'web:owner', question: 'Increase the experiment budget?',
                options: ['Six runs', 'Four runs'], defaultOption: 'Four runs', recipient: { kind: 'user', sessionId: 'web:owner' },
                createdAt: '2026-09-21T10:00:00Z', deadline: null, origin: { physicalId: 'owner-0', toolCallId: 'decision' },
                sources: [{ sessionId: 'web:peer', physicalId: 'worker-segment-0', requestId: 'worker-budget' }] },
            }] }))
            return
          }
          if (request.url?.startsWith('/api/sessions/web%3Apeer/decisions')) {
            const url = new URL(request.url, 'http://127.0.0.1')
            assert.equal(url.searchParams.get('physicalId'), 'worker-segment-0')
            response.setHeader('Content-Type', 'application/json')
            response.end(JSON.stringify({ records: [{
              request: { id: 'worker-budget', sessionId: 'web:peer', question: 'The runner can retry up to six times, exceeding the four-run budget. Should retries be capped?',
                options: ['Cap retries', 'Expand budget'], defaultOption: 'Cap retries', recipient: { kind: 'user', sessionId: 'web:peer' },
                createdAt: '2026-09-21T09:00:00Z', deadline: null, origin: { physicalId: 'worker-segment-0', toolCallId: 'worker-call' } },
            }] }))
            return
          }
          if (request.url !== '/__conversation') return next()
          response.setHeader('Content-Type', 'text/html')
          response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="app"></div><script type="module" src="/conversation-fixture.ts"></script></body></html>')
        })
      },
    }],
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  t.after(() => server.close())
  assert.ok(server.resolvedUrls?.local[0])
  if (scenario === 'inline-ask') await writeFile(resolve(directory, 'main.cjs'), inlineAskBrowser)
  else await build({
    entryPoints: [resolve(root, 'desktop', 'tests', 'fixtures', 'conversation-presentation-smoke.ts')],
    outfile: resolve(directory, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs',
    target: 'node24', external: ['electron'], logLevel: 'silent',
  })
  const env: NodeJS.ProcessEnv = { CONVERSATION_SMOKE_URL: server.resolvedUrls.local[0] }
  if (scenario === 'response-audience') env.CONVERSATION_RESPONSE_AUDIENCE_ONLY = '1'
  if (scenario === 'events') env.CONVERSATION_EVENTS_ONLY = '1'
  if (scenario === 'admin-navigation') env.CONVERSATION_NAVIGATION_ONLY = '1'
  if (scenario === 'message-direction') env.CONVERSATION_DIRECTION_ONLY = '1'
  if (scenario === 'session-exchanges') env.CONVERSATION_EXCHANGES_ONLY = '1'
  if (scenario === 'call-labels') env.CONVERSATION_CALL_LABELS_ONLY = '1'
  if (scenario === 'response-cards') env.CONVERSATION_RESPONSE_CARDS_ONLY = '1'
  if (scenario === 'reading-layout') env.CONVERSATION_READING_LAYOUT_ONLY = '1'
  for (const key of ['SystemRoot', 'WINDIR', 'PATH', 'Path', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'CONVERSATION_SCREENSHOTS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) env[key] = directory
  const child = spawn(desktopRequire('electron') as string, [resolve(directory, 'main.cjs')], {
    cwd: directory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  const timer = setTimeout(() => child.kill(), 75_000)
  t.after(() => { clearTimeout(timer); if (child.exitCode === null) child.kill() })
  const [code] = await once(child, 'close')
  assert.equal(code, 0, output)
  assert.match(output, /CONVERSATION_SMOKE_OK/)
}

const inlineAskBrowser = String.raw`
const assert = require('node:assert/strict')
const { app, BrowserWindow } = require('electron')
const { join } = require('node:path')
app.setPath('userData', join(process.cwd(), 'profile'))
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1110, height: 800, webPreferences: { sandbox: true, backgroundThrottling: false } })
  const errors = []
  win.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message) })
  const page = async script => {
    try { return await win.webContents.executeJavaScript(script) }
    catch (error) { throw new Error('Renderer failed: ' + script + '\n' + errors.join('\n'), { cause: error }) }
  }
  const frame = () => page('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  await win.loadURL(new URL('__conversation', process.env.CONVERSATION_SMOKE_URL).href)
  const readyBy = Date.now() + 15_000
  while (!await page('!!document.querySelector(".conversation-skeleton") && typeof window.__showInlineAsk === "function"')) {
    if (Date.now() >= readyBy) throw new Error('Fixture did not mount: ' + errors.join('\n'))
    await require('node:timers/promises').setTimeout(50)
  }
  await page('window.__setConversationLocale("en"); window.__showInlineAsk("unlinked", true)')
  await frame()
  assert.equal(await page('document.querySelectorAll(".ask-card").length'), 1)
  assert.equal(await page('document.querySelector(".ask-card strong").textContent'), 'Which source?')
  assert.equal(await page('document.querySelectorAll(".ask-card button").length'), 3)
  assert.equal(await page('document.querySelectorAll("[data-inline-ask-submit]").length'), 0)
  await page('document.querySelector(".ask-card button").click()')
  assert.equal(await page('window.__conversationFixture.navigation[0].option'), 'First source')
  await page('window.__showInlineAsk("linked")')
  await frame()
  assert.equal(await page('document.querySelectorAll(".ask-card").length'), 2)
  assert.equal(await page('document.querySelectorAll(".ask-round time").length'), 1)
  assert.equal(await page('document.querySelectorAll(".ask-round [role=status]").length'), 1)
  assert.equal(await page('document.querySelector("[data-inline-ask-submit]").disabled'), true)
  assert.equal(await page('document.querySelectorAll(".ask-option[aria-pressed=true]").length'), 0)
  await page('document.querySelector(".ask-option").click()')
  await frame()
  assert.match(await page('document.querySelector(".ask-round [role=status]").textContent'), /1 of 2/)
  assert.equal(await page('document.querySelector("[data-inline-ask-submit]").disabled'), true)
  await page('document.querySelectorAll(".ask-card")[1].querySelector("button[aria-controls]").click()')
  await frame()
  assert.equal(await page('window.__conversationFixture.navigation.at(-1).index'), 1)
  assert.equal(await page('document.querySelectorAll(".ask-card")[1].querySelector("button[aria-controls]").getAttribute("aria-pressed")'), 'true')
  await page('document.querySelectorAll(".ask-card").forEach(card => card.querySelector("button").click())')
  await frame()
  assert.equal(await page('document.querySelector("[data-inline-ask-submit]").disabled'), false)
  await page('document.querySelector("[data-inline-ask-submit]").click()')
  assert.deepEqual(JSON.parse(await page('JSON.stringify(window.__conversationFixture.navigation.at(-1).answers)')), [{option:'First source'}, {option:'Brief summary'}])
  const questions = [
    {content:'**旧设备升级后归谁？**\n\n两种方案都保留设备身份和目录。', options:['沿用原机主账号（推荐）','逐台确认归属']},
    {content:'谁能看到设备使用者的名字？', options:['有设备查看权限的团队成员及其 Agent，不额外开放进程、目录或执行权限','只有 Main 机主及其 Agent，其他成员只能看到使用状态']},
    {content:'这次做到什么程度？', options:['直接开始实现','先完成设计']},
  ]
  await page('window.__setConversationLocale("zh-CN"); window.__showInlineAsk("linked", false, ' + JSON.stringify(questions) + ')')
  await frame()
  await page('document.querySelector(".ask-option").click()')
  await frame()
  const choices = 'Array.from(document.querySelectorAll(".ask-card:nth-of-type(2) .ask-option"), el => el.getBoundingClientRect().top)'
  const desktop = await page(choices)
  assert.equal(desktop.length, 3)
  assert.equal(desktop[0], desktop[1])
  assert.equal(await page('document.querySelector(".ask-round [role=status]").textContent'), '已答 1 / 3 题')
  const screenshot = async name => {
    if (!process.env.CONVERSATION_SCREENSHOTS) return
    await page('document.querySelectorAll(".ask-option").forEach(el => el.getAnimations().forEach(a => a.finish()))')
    await frame()
    await require('node:fs/promises').writeFile(join(process.env.CONVERSATION_SCREENSHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  await page('document.documentElement.classList.add("dark")')
  await screenshot('inline-ask-desktop')
  await page('document.documentElement.classList.remove("dark")')
  await screenshot('inline-ask-light')
  win.setContentSize(390, 800)
  await page('document.documentElement.classList.add("dark"); window.__conversationFixture.mobileLayout = true')
  await frame()
  const mobile = await page(choices)
  assert.ok(mobile[0] < mobile[1] && mobile[1] < mobile[2])
  assert.ok(await page('Array.from(document.querySelectorAll(".ask-option")).every(el => el.scrollWidth <= el.clientWidth)'))
  await screenshot('inline-ask-mobile')
  assert.equal(await page('document.documentElement.scrollWidth <= innerWidth'), true)
  assert.ok(await page('document.querySelector(".ask-card button").getBoundingClientRect().height >= 44'))
  assert.equal(await page('document.querySelector("[data-inline-ask-submit]").textContent.trim()'), '提交回答')
  await page('window.__showInlineAsk("history")')
  await frame()
  assert.equal(await page('document.querySelectorAll(".ask-card").length'), 2)
  assert.equal(await page('document.querySelectorAll(".ask-card button, .ask-card img").length'), 0)
  assert.equal(await page('document.querySelectorAll(".ask-card .ask-answer").length'), 2)
  assert.match(await page('document.querySelectorAll(".ask-answer")[1].textContent'), /User-written answer/)
  const visual = [{content:'**这四种关注界面，你更喜欢哪一种？**', options:['A 自由画布','B 阅读手记','C 沉浸焦点','D 设计工作台'], images:['uploads/a.png','uploads/b.png','uploads/c.png','uploads/d.png']}]
  await page('window.__showInlineAsk("linked", false, '+JSON.stringify(visual)+')')
  await frame()
  const loaded = 'Promise.all(Array.from(document.querySelectorAll(".ask-image-preview img"), img => img.decode().then(()=>img.naturalWidth>0)))'
  assert.deepEqual(await page(loaded), [true,true,true,true])
  assert.equal(await page('document.documentElement.scrollWidth <= innerWidth'), true)
  await screenshot('inline-ask-images-mobile')
  await page('document.querySelectorAll(".ask-image-preview")[2].click()')
  const preview = new URL(await page('window.__conversationFixture.navigation.at(-1).preview'))
  assert.equal(preview.searchParams.get('sessionId'), 'web:owner')
  assert.equal(preview.searchParams.get('path'), 'uploads/c.png')
  assert.equal(await page('window.__conversationFixture.navigation.length'), 1)
  await page('document.querySelector(".ask-card button[aria-controls]").click()')
  assert.equal(await page('window.__conversationFixture.navigation.at(-1).custom'), true)
  win.setContentSize(1110, 800)
  await page('window.__conversationFixture.mobileLayout=false; document.documentElement.classList.remove("dark")')
  await frame()
  assert.ok(await page('document.querySelectorAll(".ask-image-choose")[3].getBoundingClientRect().bottom <= document.querySelector(".chat-composer").getBoundingClientRect().top'))
  await screenshot('inline-ask-images-desktop')
  await page('document.querySelectorAll(".ask-image-choose")[3].click()')
  assert.equal(await page('window.__conversationFixture.navigation.at(-1).option'), visual[0].options[3])
  await page('window.__showInlineAsk("history", false, '+JSON.stringify(visual)+')')
  await frame()
  assert.equal(await page('document.querySelectorAll(".ask-image-choose").length'), 0)
  assert.equal(await page('document.querySelectorAll(".ask-image-option.is-selected").length'), 1)
  assert.match(await page('document.querySelector(".ask-image-option.is-selected").textContent'), /自由画布/)
  assert.equal(await page('document.querySelectorAll(".tool-activity-group").length'), 0)
  console.log('CONVERSATION_SMOKE_OK')
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
`
