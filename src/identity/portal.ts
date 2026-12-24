import { deviceScript } from './device-script.ts';
import { portalLogo } from './portal-logo.ts';

/** The gateway supplies a fresh CSP nonce with each response. */
export function portal(nonce: string, team = false): string {
  const attr = nonce.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shadow 账号与设备</title>
<style nonce="${attr}">
:root {
  color-scheme:light; --c-grid-dot:#dcdcdc; --c-bg-soft:#f7f7f7;
  --c-bg:#f3f3f3; --c-bg-card:#fff; --c-bg-muted:#ededed; --c-border:#dedede;
  --c-text:#242424; --c-text-secondary:#525252; --c-control-border:#858585;
  --c-primary:#245bc1; --c-primary-bg:#245bc1; --c-primary-bg-hover:#1e4c9f; --c-error:#b33e3e;
}
:root.dark {
    color-scheme:dark; --c-grid-dot:#252525; --c-bg-soft:#1a1a1a;
    --c-bg:#141414; --c-bg-card:#202020; --c-bg-muted:#292929; --c-border:#353535;
    --c-text:#e7e7e7; --c-text-secondary:#b3b3b3; --c-control-border:#808080;
    --c-primary:#8bb7ff; --c-primary-bg:#315fa8; --c-primary-bg-hover:#396cbb; --c-error:#ef9b9b;
}
* { box-sizing:border-box }
body {
  margin:0; min-height:100vh; min-height:100svh; display:flex; padding:64px 16px 80px;
  font:13px/1.6 Inter,system-ui,sans-serif; color:var(--c-text);
  background:radial-gradient(var(--c-grid-dot) 1px,transparent 1px) 0 0/20px 20px var(--c-bg);
}
main { width:min(460px,100%); min-width:0; margin:auto; overflow-wrap:anywhere; --pad:32px }
h1 { display:flex; align-items:center; justify-content:center; gap:11px; font-size:25px; letter-spacing:-.03em; margin:0 0 26px }
h2 { font-size:21px; margin:0 0 10px; font-weight:600 }
p { margin:6px 0 16px; color:var(--c-text-secondary) }
fieldset { min-width:0; border:0; margin:0; padding:0 }
section,#notice:not(:empty) { padding:var(--pad); background:var(--c-bg-card); border:1px solid var(--c-border) }
section + section { padding-top:20px; border-top:none }
section + section h2 { font-size:15px }
#notice { margin:0 }
#notice:not(:empty) { padding:10px var(--pad); margin-bottom:8px }
.center { text-align:center }
.tabs { display:flex; margin:calc(-1 * var(--pad)) calc(-1 * var(--pad)) 26px }
.tabs button { flex:1; padding:8px 4px; min-height:52px; background:var(--c-bg-soft); color:var(--c-text-secondary); border:0; border-bottom:1px solid var(--c-border); font-size:14px }
.tabs button + button { border-left:1px solid var(--c-border) }
.tabs button[aria-pressed=true] { box-shadow:inset 0 2px var(--c-primary); background:var(--c-bg-card); border-bottom-color:transparent; color:var(--c-primary); font-weight:600 }
footer { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; margin-top:18px; color:var(--c-text-secondary) }
footer button { color:var(--c-primary); padding:6px; border:none; background:transparent }
footer button:hover { text-decoration:underline; background:transparent }
svg { width:16px; height:16px; flex:none; stroke:currentColor; fill:none; stroke-width:1.8; stroke-linejoin:round; stroke-linecap:round }
.hint,.step,.timer { display:flex; gap:8px; text-align:left; margin:16px 0 0 }
.hint { font-size:12px }
.step { margin:22px 0; line-height:1.75; color:inherit }
.step svg,.hint svg { margin-top:2px }
.timer { justify-content:center; align-items:center; font-variant-numeric:tabular-nums; margin-top:10px }
#theme { position:absolute; top:20px; right:22px; min-height:36px; width:36px; padding:0; color:var(--c-text-secondary); border-color:var(--c-border) }
.row { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:5px 0 }
label { display:block; margin:18px 0; font-weight:500; position:relative }
label small { float:right; font-size:12px; color:var(--c-text-secondary); font-weight:400 }
label svg { position:absolute; bottom:13px; left:13px; color:var(--c-text-secondary) }
label svg + input { padding-left:39px }
input,button { font:inherit; border:1px solid var(--c-control-border); border-radius:0; background:var(--c-bg-card); color:inherit; min-height:42px }
input { display:block; width:100%; padding:6px 12px; margin-top:6px; font-weight:400; caret-color:var(--c-primary) }
input::placeholder { color:var(--c-text-secondary); opacity:1 }
button { display:inline-flex; justify-content:center; align-items:center; gap:9px; cursor:pointer; padding:7px 14px; font-weight:500 }
form,.center .primary { margin-top:4px }
form .primary { margin-top:6px }
.primary { width:100%; font-size:14px }
button:hover { background:var(--c-bg-muted) }
button.primary { background:var(--c-primary-bg); color:white; border-color:transparent }
button.primary:hover { background:var(--c-primary-bg-hover) }
:focus-visible { outline:2px solid var(--c-primary); outline-offset:2px }
button:disabled { cursor:wait; opacity:.6 }
.error { color:var(--c-error) }
code { display:block; padding:12px; margin-bottom:12px; background:var(--c-bg-muted); font:16px/1.6 ui-monospace,monospace; user-select:all }
.pair { margin:24px 0 0; font-size:clamp(20px,7vw,28px); letter-spacing:.14em; text-align:center; background:var(--c-bg-soft); border:1px solid var(--c-border) }
.pair span { margin-inline-start:.75em }
@media (max-width:540px) {
  body { padding-top:78px; font-size:14px }
  main { margin:0 auto; --pad:20px }
  h1 { font-size:23px }
  h1 img { width:36px; height:36px }
  section { padding-block:24px }
  .tabs { margin-top:-24px }
  button,input { min-height:46px }
  input { font-size:16px }
  label svg { bottom:15px }
  #theme { top:8px; right:8px; width:44px; min-height:44px; border:none; background:transparent }
  footer { margin-top:14px }
}
</style>
</head>
<body>
<button type="button" id="theme" aria-label="深色模式"></button>
<main>
<h1><img src="${portalLogo}" width="40" height="40" alt="">Shadow</h1>
<noscript>请启用 JavaScript 后重新加载。</noscript>
<p id="notice" role="status" tabindex="-1"></p>
<fieldset id="view"></fieldset>
</main>
<script nonce="${attr}">
'use strict';
const view = document.getElementById('view');
const notice = document.getElementById('notice');
const team = ${team};
const logoutFlag = 'shadow.identity.loggedOut';

const icons = {
  moon:'M21 13a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z',
  sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0 M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  monitor:'M2 4h20v13H2zM12 17v4m-4 0h8',
  devices:'M18 8V4H2v12h10M9 16v4m-3 0h6m4-9h6v11h-6z',
  ticket:'M2 5h20v5a2 2 0 0 0 0 4v5H2v-5a2 2 0 0 0 0-4zM13 5v2m0 4v2m0 4v2',
  lock:'M4 10h16v11H4zM7 10V8a5 5 0 1 1 10 0v2m-5 5v2',
  arrow:'M4 12h16m-7-7 7 7-7 7', back:'M20 12H4m7-7-7 7 7 7',
  refresh:'M3 11a9 9 0 0 1 15-6l3 3m0-5v5h-5M21 13A9 9 0 0 1 6 19l-3-3m0 5v-5h5',
  clock:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2',
  phone:'M6 2h12v20H6zM12 18h.01', recover:'M5 19 19 5M6 5h13v13'
};
function icon(parent, name, after = false) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute('d', icons[name]);
  svg.append(path);
  if (after) parent.append(svg);
  else parent.prepend(svg);
}
const theme = document.getElementById('theme');
function setDark(dark) {
  document.documentElement.classList.toggle('dark', dark);
  theme.setAttribute('aria-pressed', String(dark));
  theme.replaceChildren();
  icon(theme, dark ? 'sun' : 'moon');
  theme.onclick = () => setDark(!dark);
}
setDark(window.matchMedia('(prefers-color-scheme: dark)').matches);

async function post(action, data = {}) {
  const result = await fetch('/identity/' + action, {
    method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  if (!result.ok) throw new Error();
  return result.json();
}
${deviceScript}

async function run(task) {
  if (view.disabled) return;
  view.disabled = true;
  notice.className = '';
  notice.textContent = '正在处理…';
  try {
    await task();
    notice.textContent = '';
  } catch {
    notice.className = 'error';
    notice.textContent = '操作未完成，请检查输入或网络后重试。';
    notice.focus();
  } finally {
    view.disabled = false;
  }
}

function add(parent, tag, text = '', style = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = style;
  parent.append(node);
  return node;
}
function section(title) {
  const block = add(view, 'section');
  add(block, 'h2', title);
  return block;
}
function row(parent, text) {
  const line = add(parent, 'div', '', 'row');
  add(line, 'bdi', text);
  return line;
}
function button(parent, title, task, style = '') {
  const node = add(parent, 'button', title, style);
  node.type = 'button';
  node.onclick = () => run(task);
  return node;
}

const fields = {
  ticket: 'Web 一次性邀请码', user: '用户名', recovery: '一次性恢复码',
  code: '新设备上显示的 8 位数字', label: '本机名称'
};
const placeholders = {
  user:'输入已有账号的用户名', ticket:'粘贴 Main 本机签发的 Web 邀请码',
  label:'例如：办公室电脑', recovery:'输入离线保存的恢复码', code:'输入 8 位数字'
};
function form(parent, names, title, submit) {
  const node = add(parent, 'form');
  node.autocomplete = 'off';
  const inputs = names.map(name => {
    const label = add(node, 'label', fields[name]);
    if (name === 'ticket') add(label, 'small', '10 分钟内有效');
    if (name === 'label') icon(label, 'monitor');
    const input = add(label, 'input');
    input.placeholder = placeholders[name];
    input.required = true;
    input.type = ['ticket', 'recovery'].includes(name) ? 'password' : 'text';
    if (name === 'code') {
      input.inputMode = 'numeric';
      input.pattern = '[0-9]{8}';
      input.maxLength = 8;
    }
    return [name, input];
  });
  const action = add(node, 'button', title, 'primary');
  action.type = 'submit';
  icon(action, 'arrow', true);
  node.onsubmit = event => {
    event.preventDefault();
    const ticket = inputs.find(([name]) => name === 'ticket')?.[1];
    if (ticket && !/^[A-Za-z0-9_-]{43}$/.test(ticket.value.trim())) {
      notice.className = 'error';
      notice.textContent = '请输入 Main 本机签发的 43 位 Web 一次性邀请码。桌面团队邀请请在 Electron 中使用。';
      ticket.focus();
      return;
    }
    return run(() => {
      const data = {};
      for (const [name, input] of inputs) {
        data[name] = input.value.trim();
        if (input.type === 'password') input.value = '';
      }
      return submit(data);
    });
  };
}

async function login(action, data) {
  const { user } = await signed(action, data);
  if (!user) throw new Error();
  try { localStorage.removeItem(logoutFlag); } catch {}
  if (team) location.replace('/');
  else await refresh();
}

let timer;
function reset() {
  clearInterval(timer);
  view.replaceChildren();
}
function screen(title) {
  reset();
  return section(title);
}
function back() {
  icon(button(add(view, 'footer'), '返回登录', () => choices(false)), 'back');
}
function choices(bound) {
  if (bound) {
    const start = screen('欢迎回来');
    start.className = 'center';
    add(start, 'p', '此浏览器已绑定，可直接登录。');
    icon(button(start, '使用本机登录', () => login('resume'), 'primary'), 'arrow', true);
    icon(add(start, 'p', '如需更换账号，请先登录，再到「账号与设备」撤销本机绑定。', 'hint'), 'lock');
    icon(button(add(view, 'footer'), '刷新绑定状态', refresh), 'refresh');
    return;
  }
  reset();
  const start = add(view, 'section');
  const tabs = add(start, 'div', '', 'tabs');
  const content = add(start, 'div');
  const existing = add(tabs, 'button', '已有账号');
  const invite = add(tabs, 'button', 'Web 邀请码');
  existing.onclick = () => select(false);
  invite.onclick = () => select(true);
  icon(existing, 'devices');
  icon(invite, 'ticket');
  function select(join) {
    if ((join ? invite : existing).getAttribute('aria-pressed') === 'true') return;
    notice.textContent = '';
    existing.setAttribute('aria-pressed', String(!join));
    invite.setAttribute('aria-pressed', String(join));
    content.replaceChildren();
    if (join) {
      add(content, 'p', '首次加入或人工恢复，请使用 Main 本机签发的 Web 一次性邀请码。');
      if (team) add(content, 'p', '桌面团队邀请仅限 Electron，不能在此使用。团队成员可查看所有项目和 Web 会话历史。');
      form(content, ['ticket', 'label'], team ? '绑定并进入工作台' : '绑定并登录', data => login('enroll', data));
    } else {
      add(content, 'p', '在原可信设备上确认，即可用此浏览器登录。');
      form(content, ['user', 'label'], '获取确认码', requestCode);
    }
    icon(add(content, 'p', '此浏览器将自动登录，请只绑定自己的设备。', 'hint'), 'lock');
  }
  select(false);
  icon(button(add(view, 'footer', '无法使用原设备？'), '恢复账号', recoverAccount), 'recover', true);
}

async function requestCode(data) {
  const { code } = await signed('request', data);
  const pending = screen('在原设备上确认');
  add(pending, 'p', '要绑定的设备：' + data.label);
  const digits = add(pending, 'code', code.slice(0, 4), 'pair');
  add(digits, 'span', code.slice(4));
  const clock = add(pending, 'p', '', 'timer');
  icon(clock, 'clock');
  const remaining = add(clock, 'span');
  icon(add(pending, 'p', team ? '在原设备点击头像，选择「添加设备」，输入上方数字并核对设备名称。' : '在原设备打开账号页，在「确认新设备」输入上方数字并核对设备名称。', 'step'), 'monitor');
  icon(add(pending, 'p', '允许登录后，回到此浏览器继续。', 'step'), 'phone');
  const finish = button(pending, '已确认，继续', () => login('finish', { code }), 'primary');
  icon(finish, 'arrow', true);
  back();
  // The server enforces the three-minute lifetime. Recalculate after background throttling.
  const end = Date.now() + 180000;
  function tick() {
    const seconds = Math.ceil((end - Date.now()) / 1000);
    if (seconds <= 0) {
      clearInterval(timer);
      remaining.textContent = '确认码已过期，请返回登录重新获取。';
      remaining.className = 'error';
      finish.disabled = true;
      return;
    }
    remaining.textContent = '确认码剩余 0' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  timer = setInterval(tick, 1000);
  tick();
}

function recoverAccount() {
  const recover = screen('恢复账号');
  add(recover, 'p', '恢复会撤销原浏览器和 Child 的个人绑定，恢复码也会失效。丢失电脑时还须请 Main 撤销执行节点。没有恢复码？请联系维护者核实身份，重新签发 Web 一次性邀请码。');
  form(recover, ['user', 'recovery', 'label'], '撤销旧设备并登录', data => {
    if (confirm('确定撤销旧的个人绑定并绑定本机？此操作不会停用执行节点。')) return login('recover', data);
  });
  back();
}

function signedIn(state) {
  const account = screen('已登录');
  const shared = team && !state.portalOnly;
  if (shared) {
    add(account, 'p', '团队共享所有项目和 Web 会话历史。订阅只是个人偏好。');
    icon(button(account, '在工作台管理账号与设备', () => location.assign('/#/settings/account'), 'primary'), 'arrow', true);
    button(row(account, ''), '进入共享工作台', () => location.assign('/'));
  }
  button(row(account, state.user), '退出登录', async () => {
    try { localStorage.setItem(logoutFlag, '1'); } catch {}
    await post('logout');
    await refresh();
  });
  add(account, 'p', '退出后仍可用本机登录。使用共享设备时，请撤销本机绑定。');
  if (shared) return;
  const approve = section('确认新设备');
  form(approve, ['code'], '核对设备', async ({ code }) => {
    const { label, id } = await post('lookup', { code });
    const check = screen('允许新设备登录？');
    add(check, 'p', '请核对确认码和设备名。只允许你正在操作的设备登录，不要替他人确认。');
    add(check, 'code', code, 'pair');
    add(row(check, '新设备名称'), 'bdi', label);
    button(check, '核对无误，允许登录', async () => {
      await signed('approve', { id });
      const done = screen('已允许登录');
      add(done, 'p', '请在新设备上点击“已确认，继续”。');
      button(done, '返回账号页', refresh);
    }, 'primary');
    button(row(check, ''), '取消', refresh);
  });
  const devices = section('已绑定设备');
  if (!state.devices?.length) add(devices, 'p', '暂无绑定设备。');
  for (const { id, label, current } of state.devices ?? []) {
    const name = label + (current ? '（当前设备）' : '');
    button(row(devices, name), '撤销绑定', async () => {
      if (!confirm('确定撤销绑定？此设备需要重新绑定才能登录：' + name)) return;
      await signed('revoke', { id });
      if (current) {
        choices(false);
        await forgetDeviceKey();
      } else await refresh();
    }, 'error').setAttribute('aria-label', '撤销绑定：' + name);
  }
  const recovery = section('一次性恢复码（可选）');
  add(recovery, 'p', '所有设备都无法使用时，可凭用户名和恢复码恢复账号。知道两者的人能接管账号并撤销全部旧设备。');
  button(recovery, state.hasRecovery ? '更换恢复码' : '生成恢复码', async () => {
    if (!confirm('新恢复码只显示一次，旧码将立即失效。准备好离线保存了吗？')) return;
    const { recovery } = await signed('rotateRecovery');
    const saved = screen('离线保存恢复码');
    add(saved, 'p', '用户名：' + state.user);
    add(saved, 'code', recovery);
    add(saved, 'p', '请妥善保管，不要与他人分享。离开后无法再次查看。');
    button(saved, '已离线保存，返回账号页', refresh, 'primary');
  });
  const projects = section('项目订阅');
  if (!state.projects?.length) add(projects, 'p', '暂无可订阅项目。');
  for (const { id, name, subscribed } of state.projects ?? []) {
    const title = subscribed ? '取消订阅' : '订阅';
    button(row(projects, name), title, async () => {
      await post('subscribe', { id, subscribed: !subscribed });
      await refresh();
    }).setAttribute('aria-label', title + '：' + name);
  }
}

async function refresh(auto = false) {
  view.replaceChildren();
  try {
    const state = await post('status');
    if (state.user) return signedIn(state);
    if (!window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
      add(screen('此浏览器无法绑定'), 'p', '请使用支持安全密钥存储的浏览器，并确保 HTTPS 证书受信任。');
      return;
    }
    const bound = await hasDeviceKey() && (await signed('binding')).bound;
    if (auto && bound) {
      let resume = false;
      try { resume = !localStorage.getItem(logoutFlag); } catch {}
      if (resume) return await login('resume');
    }
    choices(bound);
  } catch (error) {
    view.replaceChildren();
    button(view, '重新加载账号状态', refresh);
    throw error;
  }
}
window.addEventListener('pagehide', reset);
window.addEventListener('pageshow', event => { if (event.persisted) run(refresh); });
run(() => refresh(true));
</script>
</body>
</html>`;
}
