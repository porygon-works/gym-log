// 記録を失わないための確認(レビューで見つかった不具合の再発防止)
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { createClient } from '@supabase/supabase-js';
import { FakeServer, device as mk, storage, sleep, until } from './helpers/fake-supabase.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const opened = [];
const device = (...a) => { const d = mk(...a); opened.push(d); return d; };
afterEach(() => { opened.splice(0).forEach((d) => d.close()); });
const put = (server, id, extra = {}) => {
  server.tables.machines.set('m1', { id: 'm1', user_id: A, name: 'プレス', part: '', kind: 'strength', created_at: 1, updated_at: '2026-01-01T00:00:00Z' });
  server.tables.sets.set(id, { id, user_id: A, machine_id: 'm1', weight: 10, reps: 10, distance: null, calories: null, ts: 1, updated_at: '2026-01-01T00:00:00Z', ...extra });
};
const local = (n) => ({ owner: null, machines: [{ id: 'm1', name: 'プレス', createdAt: 1, part: '', kind: 'strength' }],
  sets: Array.from({ length: n }, (_, i) => ({ id: `l${i}`, machineId: 'm1', weight: 1, reps: 1, ts: i })) });

test('画面と同期層をつないで: 初回の同期が失敗したままログアウトしても、端末の記録は消えない', async () => {
  const server = new FakeServer();
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const { window: w } = new JSDOM(read('index.html').replace(/<script.*<\/script>/g, ''), { url: 'https://example.com/', runScripts: 'outside-only' });
  w.matchMedia = () => ({ matches: false }); w.confirm = () => true; w.HTMLElement.prototype.scrollTo = () => {}; w.console.error = () => {};
  w.localStorage.setItem('gymlog.v1', JSON.stringify(local(1)));
  w.GYMLOG_SUPABASE_CONFIG = { url: 'https://fake.supabase.co', anonKey: 'sb_publishable_x' };
  let client; let broken = true;
  w.supabase = { createClient: (u, k, o) => {
    client = createClient(u, k, { ...o, auth: { ...o.auth, storage: w.localStorage }, global: { fetch: (i, n) => (broken && String(i).includes('/rest/')
      ? Promise.resolve(new Response('{"code":"PGRST106","message":"schema"}', { status: 406 })) : server.handle(i, n)) } });
    client.channel = () => ({ on() { return this; }, subscribe() { return this; } });
    client.removeChannel = async () => {};
    return client;
  } };
  for (const f of ['cloud-core.js', 'cloud.js', 'app.js']) w.eval(read(f));
  const $ = (s) => w.document.querySelector(s);
  const login = async () => {
    await until(() => $('#login-form'), 'ログイン欄');
    $('#login-email').value = 'a@example.com'; $('#login-password').value = 'pw';
    $('#login-form').dispatchEvent(new w.Event('submit', { cancelable: true }));
  };
  await login();
  await until(() => /失敗/.test($('#cloud-card').textContent), '失敗の表示');
  $('#cloud-card .btn').click();
  await until(() => $('#login-form'), 'ログアウト');
  await sleep(20);
  assert.equal(JSON.parse(w.localStorage.getItem('gymlog.v1')).sets.length, 1);
  broken = false;
  await login();
  await until(() => server.tables.sets.has('l0'), '次のログインでの移行');
  await until(() => /同期済み/.test($('#cloud-card').textContent));
  $('#cloud-card .btn').click(); // 移し終えたあとは、これまでどおり端末から消える
  await until(() => JSON.parse(w.localStorage.getItem('gymlog.v1')).sets.length === 0);
  client.auth.stopAutoRefresh(); w.close();
});

test('端末の保存領域がいっぱいでも、初回の移行で記録を失わない', async () => {
  const server = new FakeServer();
  const store = storage();
  const set = store.setItem;
  store.setItem = (k, v) => { if (k.startsWith('gymlog.outbox.') && v.length > 10) throw new Error('QuotaExceededError'); set(k, v); };
  const d = device(server, { store, state: local(100) });
  const h = server.handle.bind(server);
  server.handle = async (i, n) => (n.method === 'POST' && String(i).includes('/rest/') ? new Response('{"code":"XX000","message":"boom"}', { status: 400 }) : h(i, n));
  await d.start();
  await d.cloud.signIn({ email: 'a@example.com', password: 'pw' });
  await until(() => d.status?.phase === 'error');
  assert.equal(d.state.sets.length, 100);
  assert.notEqual(d.state.owner, A); // 送り終わるまでは「移行済み」にしない
  assert.ok(d.errors.some((e) => /Quota/.test(e.message)));
  server.handle = h;
  d.fire('online');
  await until(() => server.rows('sets').length === 100, '移行');
  await d.synced();
  assert.equal(d.state.owner, A);
  assert.equal(d.state.sets.length, 100);
});

test('別のタブでログアウトされたあとの記録も、次のログインで送られる', async () => {
  const server = new FakeServer(); put(server, 's1');
  const d = device(server);
  await d.login();
  d.store.removeItem('gymlog.account'); // 別のタブがログアウトした
  await d.clients[0].auth.signOut({ scope: 'local' });
  await until(() => d.status.phase === 'signedout');
  d.addSet({ id: 'after' });
  await d.cloud.signIn({ email: 'a@example.com', password: 'pw' });
  await d.synced();
  assert.ok(server.tables.sets.has('after'));
  assert.equal(d.state.sets.length, 2);
});

test('時計がずれた端末が書いた記録も、そのあとに直せる', async () => {
  const server = new FakeServer(); put(server, 's1', { updated_at: new Date(Date.now() + 120000).toISOString() });
  const d = device(server);
  await d.login();
  d.cloud.upsertSet({ id: 's1', machineId: 'm1', weight: 20, reps: 10, ts: 1 });
  await until(() => server.tables.sets.get('s1').weight === 20, '編集の反映');
});

test('他の端末の変更を優先したときは、黙って捨てずに知らせる', async () => {
  const server = new FakeServer(); put(server, 's1');
  const d = device(server);
  await d.login();
  d.online = false;
  d.cloud.upsertSet({ id: 's1', machineId: 'm1', weight: 20, reps: 10, ts: 1 });
  Object.assign(server.tables.sets.get('s1'), { weight: 99, updated_at: new Date(Date.now() + 5000).toISOString() });
  d.goOnline();
  await d.synced();
  assert.equal(server.tables.sets.get('s1').weight, 99);
  assert.ok(d.errors.some((e) => e.code === 'conflict'));
});

test('マシンが削除済みの記録も、初回の移行で送られる', async () => {
  const server = new FakeServer();
  const state = local(1); state.machines = [];
  const d = device(server, { state });
  await d.login();
  assert.ok(server.tables.sets.has('l0'));
  assert.match(server.tables.machines.get('m1').name, /削除済み/);
});

test('メニューが読めなくても、記録の同期は成功として扱う', async () => {
  const server = new FakeServer(); put(server, 's1');
  const h = server.handle.bind(server);
  server.handle = async (i, n) => (String(i).includes('/menus') ? new Response('{"code":"42P01","message":"no table"}', { status: 404 }) : h(i, n));
  const d = device(server);
  await d.login();
  await until(() => d.errors.length);
  await sleep(20);
  assert.deepEqual([d.status.phase, d.status.pending], ['ready', false]);
});

test('圏外で開き直したら、すぐに「同期待ち」になる', async () => {
  const server = new FakeServer(); put(server, 's1');
  const d = device(server);
  await d.login();
  const off = device(server, { store: d.store, state: structuredClone(d.state), online: false });
  await off.start();
  await sleep(50);
  assert.deepEqual([off.status.phase, off.status.pending], ['ready', true]);
});

test('Realtime: 自分の書き込みと、知らない行の削除では読み直さない。他の端末の変更では読み直す', async () => {
  const server = new FakeServer(); put(server, 's1');
  const d = device(server);
  await d.login();
  await sleep(20);
  const [, onSets] = d.channel.cbs;
  const n = server.log.length;
  onSets({ eventType: 'UPDATE', new: { ...server.tables.sets.get('s1') }, old: {} });
  onSets({ eventType: 'DELETE', new: {}, old: { id: 'unknown' } });
  await sleep(400);
  assert.equal(server.log.length, n);
  server.tables.sets.delete('s1');
  onSets({ eventType: 'DELETE', new: {}, old: { id: 's1' } });
  await until(() => d.state.sets.length === 0, '削除の反映');
});
