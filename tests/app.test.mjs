// 画面(app.js)を jsdom で動かし、これまでの機能と、ログイン・メニューの変更を確かめる。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const root = new URL('../', import.meta.url);
const read = (f) => readFileSync(new URL(f, root), 'utf8');
const pad = (n) => String(n).padStart(2, '0');
const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = key(new Date());

function app(stored) {
  const dom = new JSDOM(read('index.html').replace(/<script.*<\/script>/g, ''), { url: 'https://example.com/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  const calls = [];
  w.matchMedia = () => ({ matches: false });
  w.confirm = () => true;
  w.HTMLElement.prototype.scrollTo = () => {};
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  w.console.error = () => {};
  if (stored) w.localStorage.setItem('gymlog.v1', JSON.stringify(stored));
  w.eval(read('cloud-core.js'));
  let hooks;
  const rec = (n) => (...a) => { calls.push([n, ...JSON.parse(JSON.stringify(a))]); return n === 'signIn' ? Promise.resolve(false) : undefined; };
  w.GymCloud = { init: (h) => { hooks = h; }, signedIn: true, migrated: true, signOut: async () => {} };
  for (const n of ['signIn', 'upsertMachine', 'upsertSet', 'removeSet', 'removeMachineAndSets', 'bulkUpsert']) w.GymCloud[n] = rec(n);
  w.eval(read('app.js'));
  const $ = (s) => w.document.querySelector(s);
  return {
    w, $, calls, hooks,
    click: (s) => (typeof s === 'string' ? $(s) : s).click(),
    submit: (s) => $(s).dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true })),
    saved: () => JSON.parse(w.localStorage.getItem('gymlog.v1')),
    close: () => w.close(),
  };
}
const base = () => ({ machines: [{ id: 'm1', name: 'レッグプレス', createdAt: 1, part: '脚', kind: 'strength' }], sets: [] });
const row = (id, at, items = [{ name: 'レッグプレス', weight: 80, reps: 15, sets: 3 }]) => ({ id, date: today, items, source: 'Muse', created_at: new Date(at).toISOString() });

test('メールとパスワードでログインする', async () => {
  const a = app();
  a.hooks.onStatus({ phase: 'signedout', email: '', pending: false });
  assert.equal(a.$('#login-password').type, 'password');
  a.$('#login-email').value = ' a@example.com ';
  a.$('#login-password').value = 'pw';
  a.submit('#login-form');
  assert.deepEqual(a.calls.at(-1), ['signIn', { email: 'a@example.com', password: 'pw' }]);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(a.$('#login-form button').disabled, false); // 失敗したら、もう一度押せる
  assert.equal(JSON.stringify(a.w.localStorage).includes('pw'), false);
  assert.doesNotMatch(a.$('#cloud-card').textContent, /Google/);
  a.hooks.onError({ code: 'invalid_credentials', message: 'x' });
  assert.match(a.$('#toast').textContent, /メールかパスワードが違います/);
  a.close();
});

test('キーが未設定のときは、設定ファイルを案内する', () => {
  const a = app();
  a.hooks.onStatus({ phase: 'unconfigured' });
  assert.match(a.$('#cloud-card').textContent, /supabase-config\.js/);
  a.close();
});

test('クラウドのメニューを表示し、保存する', () => {
  const a = app(base());
  a.hooks.onMenu(row('n1', Date.now()));
  assert.match(a.$('#menu-card').textContent, /レッグプレス80kg × 15回 × 3セット/);
  assert.equal(a.saved().menu.items.length, 1);
  a.close();
});

test('手で貼ったメニューや「消す」は、古いクラウドのメニューで戻らない。新しいものは反映する', () => {
  const a = app(base());
  const t = Date.now();
  a.$('#menu-text').value = `gymlog-menu\n${today}\nレッグプレス 100kg×5 ×2`;
  a.submit('#menu-form');
  a.hooks.onMenu(row('n1', t - 60000));
  assert.match(a.$('#menu-card').textContent, /100kg/);
  a.hooks.onMenu(row('n2', t + 60000));
  assert.match(a.$('#menu-card').textContent, /80kg/);
  a.click([...a.w.document.querySelectorAll('#menu-card .btn')].find((b) => b.textContent === '消す'));
  const b = app(a.saved());
  b.hooks.onMenu(row('n2', t + 60000));
  assert.equal(b.saved().menu, null);
  a.close(); b.close();
});

test('記録 → 履歴 → 編集 → 削除', () => {
  const a = app(base());
  a.$('#weight').value = '82.5'; a.$('#reps').value = '8';
  a.click('#add-set');
  assert.match(a.$('#today-sets').textContent, /82.5kg × 8/);
  assert.equal(a.calls.at(-1)[0], 'upsertSet');
  a.click('[data-tab=history]');
  assert.match(a.$('#history-list').textContent, /レッグプレス.*82.5kg × 8/);
  a.click('[aria-label="この記録を編集"]');
  a.$('#edit-v1').value = '90';
  a.submit('#edit-form');
  assert.equal(a.calls.at(-1)[1].weight, 90);
  assert.match(a.$('#history-list').textContent, /90kg/);
  a.click('#history-list [aria-label="この記録を削除"]');
  assert.equal(a.calls.at(-1)[0], 'removeSet');
  assert.equal(a.saved().sets.length, 0);
  a.close();
});

test('有酸素の記録と、管理タブでのマシンの追加・削除', () => {
  const a = app(base());
  a.click('[data-tab=admin]');
  a.$('#machine-kind').value = 'cardio'; a.$('#machine-name').value = 'ラン';
  a.submit('#machine-form');
  assert.match(a.$('#machine-list').textContent, /有酸素\(1\)ラン/);
  a.click('[data-tab=record]');
  a.click(a.$('#mode-chips').children[1]);
  a.$('#distance').value = '1.5'; a.$('#calories').value = '100';
  a.click('#add-cardio');
  assert.equal(a.calls.at(-1)[1].distance, 1.5);
  a.click('[data-tab=admin]');
  a.click('[aria-label="ランを削除"]');
  assert.equal(a.calls.at(-1)[0], 'removeMachineAndSets');
  assert.equal(a.calls.at(-1)[2].length, 1);
  a.close();
});

test('タイマー: 記録すると始まり、延長とリセットができる', () => {
  const a = app(base());
  a.click('#add-set');
  assert.ok(a.$('#timer').classList.contains('running'));
  const end = Number(a.w.localStorage.getItem('gymlog.timerEnd'));
  a.click('#timer-add');
  assert.equal(Number(a.w.localStorage.getItem('gymlog.timerEnd')), end + 30000);
  a.click('#timer-toggle');
  assert.ok(a.$('#timer').classList.contains('idle'));
  a.close();
});

test('クラウドからの記録を画面に反映する', () => {
  const a = app(base());
  a.hooks.onRemote('sets', [{ id: 's', machineId: 'm1', weight: 60, reps: 12, ts: Date.now() }]);
  assert.match(a.$('#today-sets').textContent, /60kg × 12/);
  a.close();
});

test('版の番号がそろい、必要なファイルがすべてキャッシュされる', () => {
  const v = read('app.js').match(/APP_VERSION = 'v(\d+)'/)[1];
  assert.equal(read('sw.js').match(/CACHE = 'gymlog-v(\d+)'/)[1], v);
  assert.ok(Number(v) > 31);
  const assets = [...read('sw.js').match(/ASSETS = \[([^]*?)\]/)[1].matchAll(/'(.+?)'/g)].map((m) => m[1]);
  for (const f of assets) assert.ok(existsSync(new URL(f, root)), f);
  const scripts = [...read('index.html').matchAll(/<script src="(.+?)"/g)].map((m) => m[1]);
  assert.deepEqual(scripts, ['supabase-config.js', 'firebase-config.js', 'cloud-core.js', 'drive.js', 'cloud.js', 'app.js']);
  for (const f of scripts) assert.ok(assets.includes(f), `${f} がキャッシュ対象にない`);
});

test('Service Worker は SDK だけを横取りし、Supabase の通信には触らない', () => {
  const on = {};
  const self = { addEventListener: (e, f) => { on[e] = f; }, location: { origin: 'https://example.com' } };
  new Function('self', 'caches', 'fetch', read('sw.js'))(self, { open: async () => ({ match: async () => 1, put() {} }) }, async () => ({ ok: false }));
  const hit = (url) => { let r = false; on.fetch({ request: { method: 'GET', url }, respondWith: () => { r = true; } }); return r; };
  const sdk = read('cloud.js').match(/SDK = '(.+?)'/)[1];
  assert.equal(hit(sdk), true);
  assert.ok(read('sw.js').includes(`'${sdk}'`), '更新直後に圏外でも起動できるよう、SDK を先に保存する');
  assert.equal(hit('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js'), true);
  assert.equal(hit('https://x.supabase.co/rest/v1/sets'), false);
});

test('SDK の改ざん検知の値は、テストで使う版と一致する', async () => {
  const { createHash } = await import('node:crypto');
  const js = readFileSync(new URL('node_modules/@supabase/supabase-js/dist/umd/supabase.js', root));
  const { version } = JSON.parse(read('node_modules/@supabase/supabase-js/package.json'));
  assert.ok(read('cloud.js').includes(`sha384-${createHash('sha384').update(js).digest('base64')}`));
  assert.ok(read('cloud.js').includes(`supabase-js@${version}/`));
});

test('公開するファイルに秘密のキーが入っていない', () => {
  const w = {};
  new Function('window', read('supabase-config.js'))(w);
  assert.equal(w.GYMLOG_SUPABASE_CONFIG.url, 'https://ipwrkyjmvrmhwhurhuly.supabase.co');
  assert.doesNotMatch(read('supabase-config.js'), /['"]sb_secret_|['"]eyJ[^'"]*c2VydmljZV9yb2xl/);
});
