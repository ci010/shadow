import type { IpcRenderer } from 'electron'
import { realtimeChannels, type RealtimeState } from './realtime-contract.js'

// Standalone, script-free document. No state is interpolated into the URL.
export const barUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Shadow</title>
<style>
:root { --c-bg-card:#202020; --c-bg-muted:#292929; --c-text:#e7e7e7; --c-text-secondary:#b3b3b3;
  --c-primary:#8bb7ff; --c-error:#ef9b9b; --c-error-bg:#402729; --c-warn:#e4ba70 }
body { margin:0; height:100vh; overflow:hidden; padding:0 6px 0 10px; display:flex; align-items:center;
  background:var(--c-bg-card); color:var(--c-text); user-select:none; -webkit-app-region:drag;
  white-space:nowrap; font:13px/20px system-ui,sans-serif }
svg { width:16px; height:16px; fill:none; stroke:currentColor; stroke-width:1.5 }
#grip { width:8px; height:16px; color:var(--c-text-secondary); margin-right:12px }
#wave { display:flex; gap:2px; align-items:center; margin-right:11px }
i { width:2px; background:var(--c-primary); height:2px }
@media (prefers-reduced-motion:no-preference) { i { transition:height 85ms ease-out } }
#phase { font-weight:550 }
body[data-phase=waiting] #phase { color:var(--c-warn) }
body[data-phase=error] #phase { color:var(--c-error) }
#detail { flex:1; margin:0 10px 0 8px; color:var(--c-text-secondary); overflow:hidden; text-overflow:ellipsis }
#tasks { font-variant-numeric:tabular-nums; margin-right:12px; font-size:12px; color:var(--c-text-secondary) }
button { -webkit-app-region:no-drag; cursor:pointer; font:inherit; font-weight:500; display:flex; align-items:center; gap:5px;
  color:inherit; border:0; padding:0 8px; height:32px; background:transparent }
button:hover { background:var(--c-bg-muted) }
button:focus-visible { outline:2px solid var(--c-primary); outline-offset:-2px }
#stop { color:var(--c-error); background:var(--c-error-bg); margin-right:4px }
#stop:hover { background:var(--c-error); color:var(--c-bg-card) }
#stop svg { width:10px; fill:currentColor; stroke:none }
@media (max-width:450px) {
  #open svg, #hide svg { display:none }
  button { padding:0 5px }
  #tasks { margin-right:6px }
  #wave { gap:1px; margin-right:6px }
}
@media (max-width:375px) {
  body { font-size:12px }
  #grip { display:none }
  #detail { margin:0 3px }
  #wave i:nth-child(even) { display:none }
}
</style>
<svg id="grip" viewBox="0 0 8 16" aria-hidden="true"><path stroke-width="2" d="M1 3h2m2 0h2M1 8h2m2 0h2M1 13h2m2 0h2"/></svg>
<div id="wave" aria-hidden="true"></div><span id="phase" role="status"></span><bdi id="detail"></bdi><span id="tasks"></span>
<button id="stop"><svg viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10"/></svg><span></span></button>
<button id="open"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7 3H2v11h11V9M9 2h5v5m0-5L7 9"/></svg><span></span></button>
<button id="hide"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 6 5 5 5-5"/></svg><span></span></button>`)

const labels = {
  'zh-CN': { idle: '就绪', listening: '聆听中', thinking: '思考中', acting: '执行中', waiting: '等待回复', error: '出错', stop: '停止', open: '返回', hide: '收起' },
  en: { idle: 'Ready', listening: 'Listening', thinking: 'Thinking', acting: 'Running', waiting: 'Waiting', error: 'Error', stop: 'Stop', open: 'Open', hide: 'Hide' },
}

// Runs only in the isolated preload world. No bridge is exposed to the bar.
export function installBarView(ipc: IpcRenderer) {
  window.addEventListener('DOMContentLoaded', () => {
    const get = (id: string) => document.getElementById(id)!
    const bars = Array.from({ length: 11 }, () => get('wave').appendChild(document.createElement('i')))
    const actions = ['stop', 'open', 'hide'] as const
    for (const action of actions) get(action).onclick = event => {
      if (event.isTrusted) ipc.send(realtimeChannels.action, action)
    }
    let previous: RealtimeState | undefined
    ipc.on(realtimeChannels.state, (_event, state: RealtimeState) => {
      const { locale, phase, level, tasks, text } = state
      const copy = labels[locale]
      const translate = locale !== previous?.locale
      if (translate) {
        document.documentElement.lang = locale
        for (const action of actions) get(action).querySelector('span')!.textContent = copy[action]
      }
      if (translate || phase !== previous?.phase) {
        document.body.dataset.phase = phase
        get('phase').textContent = copy[phase]
      }
      if (translate || tasks !== previous?.tasks) get('tasks').textContent = locale === 'en'
        ? `${tasks} task${tasks === 1 ? '' : 's'}` : `${tasks} 项任务`
      if (translate || phase !== previous?.phase || text !== previous?.text) get('detail').textContent = text === copy[phase] ? '' : text
      if (level !== previous?.level) bars.forEach((bar, i) => {
        const envelope = Math.sin((i + 1) * Math.PI / (bars.length + 1))
        bar.style.height = `${2 + Math.round(level * 24 * envelope * (0.68 + 0.32 * Math.cos(i * 2.4 + level * 8)))}px`
      })
      previous = state
    })
  }, { once: true })
}
