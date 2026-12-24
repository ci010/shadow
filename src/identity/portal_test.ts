import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { portal } from './portal.ts';

// Exercise the delivered script with synthetic DOM nodes and account responses only.
class Element {
  children: Element[] = [];
  attributes = new Map<string, string>();
  textContent = '';
  disabled = false;
  value = '';
  onclick!: () => Promise<void>;
  onsubmit!: (event: { preventDefault(): void }) => Promise<void>;
  constructor(readonly tag: string) {}
  append(child: Element) { this.children.push(child); }
  prepend(child: Element) { this.children.unshift(child); }
  focus() {}
  replaceChildren() { this.children = []; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name); }
  all(): Element[] { return [this, ...this.children.flatMap(child => child.all())]; }
  text(): string { return this.all().map(el => el.textContent).join(''); }
  button(label: string) {
    const button = this.all().find(el => el.tag === 'button' && el.textContent === label);
    assert.ok(button, label);
    return button;
  }
}

async function openPortal(team: boolean, user?: string, bound = false, portalOnly = false) {
  const html = portal('test', team);
  const script = html.match(/<script nonce="test">([\s\S]+)<\/script>/)?.[1];
  assert.ok(script);
  const view = new Element('fieldset');
  const paths: string[] = [];
  const actions: string[] = [];
  let now = 0;
  let tick: (() => void) | undefined;
  const navigate = (path: string) => paths.push(path);
  const context = {
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, isSecureContext: true, crypto: { subtle: {} }, indexedDB: {} },
    document: {
      documentElement: { classList: { toggle() {} } },
      getElementById: (id: string) => id === 'view' ? view : new Element(id),
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_ns: string, tag: string) => new Element(tag),
    },
    location: { assign: navigate, replace: navigate },
    localStorage: { getItem: () => '1', removeItem() {} },
    Date: { now: () => now },
    setInterval: (fn: () => void) => { tick = fn; },
    clearInterval: () => { tick = undefined; },
    fetch: async (path: string) => {
      assert.equal(path, '/identity/status');
      return { ok: true, json: () => ({ user, portalOnly }) };
    },
    mockBound: async () => bound,
    mockSigned: async (action: string) => {
      actions.push(action);
      return { bound, code: '01234567', user: 'alice' };
    },
  };
  await runInNewContext(script.replace('run(() => refresh(true));',
    'hasDeviceKey = mockBound; signed = mockSigned; run(() => refresh(true));'), context);
  return { view, paths, actions, expire() { now += 180000; tick?.(); } };
}

test('account portal uses nonce-protected script/style and inline branding', () => {
  const html = portal('a"<&');
  assert.equal(html.match(/nonce="a&quot;&lt;&amp;"/g)?.length, 2);
  assert.match(html, /<img src="data:image\/png;base64,/);
  assert.doesNotMatch(html, /<script[^>]+src=|style="/);
});

test('team login starts with trusted-device confirmation and separates Web invitations', async () => {
  const { view, actions, expire } = await openPortal(true);
  assert.equal(view.button('已有账号').getAttribute('aria-pressed'), 'true');
  await view.button('Web 邀请码').onclick();
  assert.match(view.text(), /Main 本机签发的 Web 一次性邀请码/);
  assert.match(view.text(), /桌面团队邀请仅限 Electron/);
  await view.button('已有账号').onclick();
  await view.all().find(el => el.tag === 'form')!.onsubmit({ preventDefault() {} });
  assert.deepEqual(actions, ['request']);
  assert.match(view.text(), /01234567确认码剩余 03:00/);
  expire();
  assert.equal(view.button('已确认，继续').disabled, true);
  await view.button('返回登录').onclick();
  await view.button('恢复账号').onclick();
  assert.match(view.text(), /一次性恢复码/);
});

test('desktop invitation is not submitted as a Web ticket', async () => {
  const { view, actions, paths } = await openPortal(true);
  await view.button('Web 邀请码').onclick();
  const ticket = view.all().find(el => el.tag === 'input')!;
  const submit = () => view.all().find(el => el.tag === 'form')!.onsubmit({ preventDefault() {} });
  ticket.value = 'shadow-child:v1:example';
  await submit();
  assert.deepEqual(actions, []);
  ticket.value = 'a'.repeat(43);
  await submit();
  assert.deepEqual(actions, ['enroll']);
  assert.deepEqual(paths, ['/']);
  assert.equal(ticket.value, '');
});

test('bound browser after explicit logout waits for login and returns to workbench', async () => {
  const { view, actions, paths } = await openPortal(true, undefined, true);
  assert.deepEqual(paths, []);
  await view.button('使用本机登录').onclick();
  assert.deepEqual(actions, ['binding', 'resume']);
  assert.deepEqual(paths, ['/']);
});

test('team account opens workbench settings only on demand; standalone retains management', async () => {
  const { view, paths } = await openPortal(true, 'alice');
  assert.deepEqual(paths, []);
  assert.doesNotMatch(view.text(), /已绑定设备|确认新设备|生成恢复码|项目订阅/);
  await view.button('在工作台管理账号与设备').onclick();
  assert.deepEqual(paths, ['/#/settings/account']);
  const migrated = await openPortal(true, 'alice', false, true);
  assert.doesNotMatch(migrated.view.text(), /进入共享工作台/);
  assert.match(migrated.view.text(), /确认新设备.*已绑定设备.*生成恢复码.*项目订阅/);
  const standalone = await openPortal(false, 'alice');
  assert.match(standalone.view.text(), /确认新设备.*已绑定设备.*生成恢复码.*项目订阅/);
});
