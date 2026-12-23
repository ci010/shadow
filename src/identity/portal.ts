import { deviceScript } from './device-script.ts';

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
  color-scheme:light;
  --c-bg:#f3f3f3; --c-bg-card:#fff; --c-bg-muted:#ededed; --c-border:#dedede;
  --c-text:#242424; --c-text-secondary:#525252; --c-control-border:#858585;
  --c-primary:#245bc1; --c-primary-bg:#245bc1; --c-primary-bg-hover:#1e4c9f; --c-error:#b33e3e;
}
@media (prefers-color-scheme:dark) {
  :root {
    color-scheme:dark;
    --c-bg:#141414; --c-bg-card:#202020; --c-bg-muted:#292929; --c-border:#353535;
    --c-text:#e7e7e7; --c-text-secondary:#b3b3b3; --c-control-border:#808080;
    --c-primary:#8bb7ff; --c-primary-bg:#315fa8; --c-primary-bg-hover:#396cbb; --c-error:#ef9b9b;
  }
}
* { box-sizing:border-box }
body { margin:0; font:14px/1.6 Inter,system-ui,sans-serif; color:var(--c-text); background:var(--c-bg) }
main { max-width:640px; margin:5vh auto; padding:clamp(16px,5vw,32px); background:var(--c-bg-card); overflow-wrap:anywhere }
h1 { font-size:21px; font-weight:500; margin:0 }
h2 { font-size:15px; margin:0 0 8px }
p { margin:6px 0 12px; color:var(--c-text-secondary) }
fieldset { min-width:0; border:0; margin:0; padding:0 }
section { padding-top:16px; margin-top:20px; border-top:1px solid var(--c-border) }
.row { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:5px 0 }
label { display:block; margin:12px 0; font-size:13px }
input,button { font:inherit; border:1px solid var(--c-control-border); border-radius:0; background:var(--c-bg-card); color:inherit; min-height:38px }
input { display:block; width:100%; padding:6px 10px; margin-top:4px; font-size:16px; caret-color:var(--c-primary) }
button { cursor:pointer; padding:7px 14px; font-size:13px; font-weight:500 }
button:hover { background:var(--c-bg-muted) }
button.primary { background:var(--c-primary-bg); color:white; border-color:transparent }
button.primary:hover { background:var(--c-primary-bg-hover) }
:focus-visible { outline:2px solid var(--c-primary); outline-offset:2px }
button:disabled { cursor:wait; opacity:.6 }
.error { color:var(--c-error) }
code { display:block; padding:12px; margin-bottom:12px; background:var(--c-bg-muted); font:16px/1.6 ui-monospace,monospace; user-select:all }
.pair { font-size:24px; letter-spacing:.16em; text-align:center }
@media (max-width:640px) { main { margin:0 } button,input { min-height:44px } }
</style>
</head>
<body>
<main>
<h1>Shadow 账号与设备</h1>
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
  ticket: '邀请码', user: '用户名', recovery: '一次性恢复码',
  code: '新设备上显示的 8 位数字', label: '本机名称'
};
function form(parent, names, title, submit) {
  const node = add(parent, 'form');
  node.autocomplete = 'off';
  const inputs = names.map(name => {
    const input = add(add(node, 'label', fields[name]), 'input');
    input.required = true;
    input.type = ['ticket', 'recovery'].includes(name) ? 'password' : 'text';
    if (name === 'code') {
      input.inputMode = 'numeric';
      input.pattern = '[0-9]{8}';
      input.maxLength = 8;
    }
    return [name, input];
  });
  add(node, 'button', title, 'primary').type = 'submit';
  node.onsubmit = event => {
    event.preventDefault();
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

function screen(title) {
  view.replaceChildren();
  return section(title);
}
function choices(bound) {
  const start = screen('登录 Shadow');
  if (bound) {
    add(start, 'p', '此浏览器已绑定。要更换账号，请先登录，在账号页撤销本机绑定。');
    button(start, '使用本机登录', () => login('resume'), 'primary');
    button(row(start, ''), '刷新绑定状态', refresh);
    return;
  }
  add(start, 'p', '绑定后，此浏览器可自动登录。请只在你自己的设备上操作。');
  const back = parent => button(row(parent, ''), '返回登录', () => choices(false));
  const options = start;
  button(row(options, '已有账号'), '通过原设备绑定', () => {
    const bind = screen('绑定新设备');
    add(bind, 'p', '在原设备打开 Shadow 账号页，准备确认此次绑定。');
    form(bind, ['user', 'label'], '获取确认码', async data => {
      const { code } = await signed('request', data);
      const pending = screen('在原设备上确认');
      add(pending, 'p', '在原设备的账号页输入下方数字，核对设备名后确认。请在 3 分钟内回到这里继续。');
      add(pending, 'code', code, 'pair');
      add(pending, 'p', '本机名称：' + data.label + '。超时请返回登录，重新获取确认码。');
      button(pending, '已确认，继续', () => login('finish', { code }), 'primary');
      back(pending);
    });
    back(bind);
  }, 'primary');
  button(row(options, '首次加入或人工恢复'), '使用邀请码', () => {
    const enroll = screen('使用邀请码绑定');
    add(enroll, 'p', '请输入 Main 本机签发的 10 分钟有效邀请码。此邀请码只能使用一次。');
    form(enroll, ['ticket', 'label'], '绑定并登录', data => login('enroll', data));
    back(enroll);
  });
  button(row(options, '无法使用原设备'), '使用恢复码', () => {
    const recover = screen('恢复账号');
    add(recover, 'p', '恢复成功后，所有旧设备都会被撤销，恢复码也会失效。没有恢复码？请联系 Main 维护者核实身份，重新签发邀请码。');
    form(recover, ['user', 'recovery', 'label'], '撤销旧设备并登录', data => {
      if (confirm('确定撤销所有旧设备并绑定本机？')) return login('recover', data);
    });
    back(recover);
  });
}

function signedIn(state) {
  const account = screen('已登录');
  if (team) {
    add(account, 'p', '团队共享所有项目和 Web 会话历史。订阅只是个人偏好。');
    button(account, '进入共享工作台', () => location.assign('/'), 'primary');
  }
  button(row(account, state.user), '退出登录', async () => {
    try { localStorage.setItem(logoutFlag, '1'); } catch {}
    await post('logout');
    await refresh();
  });
  add(account, 'p', '退出后仍可用本机登录。使用共享设备时，请撤销本机绑定。');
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
window.addEventListener('pagehide', () => view.replaceChildren());
window.addEventListener('pageshow', event => { if (event.persisted) run(refresh); });
run(() => refresh(true));
</script>
</body>
</html>`;
}
