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
code { display:block; padding:12px; background:var(--c-bg-muted); font:16px/1.6 ui-monospace,monospace; user-select:all }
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

async function post(action, data = {}) {
  const result = await fetch('/identity/' + action, {
    method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  if (!result.ok) throw new Error();
  return result.json();
}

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
  add(line, 'span', text);
  return line;
}
function button(parent, title, task, style = '') {
  const node = add(parent, 'button', title, style);
  node.type = 'button';
  node.onclick = () => run(task);
  return node;
}

const fields = {
  ticket: '开通票据', user: '用户名', recovery: '长期绑定码',
  code: 'Authenticator 动态验证码', label: '设备名称'
};
function form(parent, names, title, submit) {
  const node = add(parent, 'form');
  node.autocomplete = 'off';
  const inputs = names.map(name => {
    const input = add(add(node, 'label', fields[name]), 'input');
    input.required = true;
    input.type = ['ticket', 'recovery', 'code'].includes(name) ? 'password' : 'text';
    if (name === 'code') input.inputMode = 'numeric';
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

async function change(action, data) {
  await post(action, data);
  await refresh();
}
function showRecovery(user, recovery) {
  view.replaceChildren();
  const saved = section('离线保存长期绑定码');
  add(saved, 'p', '用户名：' + user);
  add(saved, 'code', recovery);
  add(saved, 'p', '绑定新设备或恢复访问时，需要用户名、长期绑定码和动态验证码。离开此页前请离线保存绑定码。');
  button(saved, '已离线保存，继续', refresh, 'primary');
}
function unbound() {
  form(section('首次开通'), ['ticket'], '设置验证器', async ({ ticket }) => {
    const { secret, user } = await post('setup', { ticket });
    view.replaceChildren();
    const setup = section('设置验证器 · ' + user);
    add(setup, 'p', '在 Authenticator 中添加基于时间的账号，手动输入以下密钥。不要与他人分享。');
    add(setup, 'code', secret);
    add(setup, 'p', '密钥只显示一次。取消、刷新、服务重启或连续五次验证失败后，请联系管理员重新签发票据。');
    form(setup, ['code', 'label'], '验证并绑定', async ({ code, label }) => {
      const { recovery } = await post('enroll', { ticket, code, label });
      showRecovery(user, recovery);
    });
    button(row(setup, ''), '取消', refresh);
  });
  form(section('绑定新设备或恢复访问'), ['user', 'recovery', 'code', 'label'], '绑定此设备',
    data => change('bind', data));
}

function passkeys(parent, state, register) {
  add(parent, 'p', '通行密钥可跨设备同步，用于登录，不能代替设备绑定。');
  const pk = window.PublicKeyCredential;
  const method = register ? 'create' : 'get';
  const parser = register ? 'parseCreationOptionsFromJSON' : 'parseRequestOptionsFromJSON';
  if (!state.passkeys || !window.isSecureContext || typeof pk?.[parser] !== 'function' ||
      typeof pk.prototype.toJSON !== 'function' || typeof navigator.credentials?.[method] !== 'function') {
    add(parent, 'p', '当前环境不支持通行密钥。');
    return;
  }
  if (register) {
    form(parent, ['code'], '添加通行密钥', async data => {
      const publicKey = pk.parseCreationOptionsFromJSON(await post('registerOptions', data));
      const credential = await navigator.credentials.create({ publicKey });
      await change('register', { response: credential.toJSON() });
    });
  } else {
    button(parent, '使用通行密钥登录', async () => {
      const publicKey = pk.parseRequestOptionsFromJSON(await post('loginOptions'));
      const credential = await navigator.credentials.get({ publicKey });
      await change('login', { response: credential.toJSON() });
    }, 'primary');
  }
}

function signedIn(state) {
  const account = section('已登录');
  if (${team}) {
    add(account, 'p', '团队共享所有项目和 Web 会话历史。订阅只是个人偏好。你可以查看他人的会话，引用选段到自己的新会话。');
    button(account, '进入共享工作台', () => location.assign('/'), 'primary');
  }
  button(row(account, state.user), '退出登录', () => change('logout'));
  add(account, 'p', '退出只结束当前会话，不会解绑设备。使用共享设备时，请撤销当前设备的绑定。');
  const devices = section('已绑定设备');
  if (!state.devices?.length) add(devices, 'p', '暂无绑定设备。');
  for (const { id, label, current } of state.devices ?? []) {
    const name = label + (current ? '（当前设备）' : '');
    button(row(devices, name), '撤销绑定', async () => {
      if (confirm('撤销 ' + name + ' 的绑定？再次绑定需要长期绑定码和动态验证码。')) {
        await change('revoke', { id });
      }
    }, 'error').setAttribute('aria-label', '撤销绑定：' + name);
  }
  const recovery = section('更换长期绑定码');
  add(recovery, 'p', '旧码将立即失效，已绑定设备不受影响。请使用尚未用过的新动态验证码。');
  form(recovery, ['code'], '更换绑定码', async data => {
    if (confirm('确定让旧绑定码失效？')) showRecovery(state.user, (await post('rotateRecovery', data)).recovery);
  });
  const projects = section('项目订阅');
  if (!state.projects?.length) add(projects, 'p', '暂无可订阅项目。');
  for (const { id, name, subscribed } of state.projects ?? []) {
    const title = subscribed ? '取消订阅' : '订阅';
    button(row(projects, name), title, () => change('subscribe', { id, subscribed: !subscribed }))
      .setAttribute('aria-label', title + '：' + name);
  }
  const keys = section('通行密钥（' + state.keyCount + '）');
  passkeys(keys, state, true);
  if (state.keyCount) {
    add(keys, 'p', '重置后将撤销所有其他设备，本机恢复为仅凭设备登录。密码管理器中的副本需要自行清理。');
    form(keys, ['code'], '重置全部通行密钥', async data => {
      if (confirm('确定重置全部通行密钥并撤销其他设备？')) await change('resetPasskeys', data);
    });
  }
}

async function refresh() {
  view.replaceChildren();
  try {
    const state = await post('status');
    if (state.user) signedIn(state);
    else if (state.bound) {
      const login = section('已绑定 · ' + state.bound);
      if (state.keyCount > 0) {
        passkeys(login, state, false);
        form(section('无法使用通行密钥？用动态验证码恢复登录'), ['code'], '验证并恢复登录',
          data => change('resume', data));
      } else button(login, '恢复登录', () => change('resume'), 'primary');
    } else unbound();
  } catch (error) {
    view.replaceChildren();
    button(view, '重新加载账号状态', refresh);
    throw error;
  }
}
window.addEventListener('pagehide', () => view.replaceChildren());
window.addEventListener('pageshow', event => { if (event.persisted) run(refresh); });
run(refresh);
</script>
</body>
</html>`;
}
