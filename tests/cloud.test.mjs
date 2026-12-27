import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeServer, device as mk, storage, sleep, until } from './helpers/fake-supabase.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const opened = [];
const device = (...a) => { const d = mk(...a); opened.push(d); return d; };
afterEach(() => { opened.splice(0).forEach((d) => d.close()); });
const ids = (l) => l.map((x) => x.id).sort();
const seed = (server, n = 1) => {
  server.tables.machines.set('m1', { id: 'm1', user_id: A, name: 'プレス', part: '脚', kind: 'strength', created_at: 1, updated_at: '2026-01-01T00:00:00+00:00' });
  for (let i = 0; i < n; i++) {
    const id = `s${String(i).padStart(5, '0')}`;
    server.tables.sets.set(id, { id, user_id: A, machine_id: 'm1', weight: 80, reps: 10, distance: null, calories: null, ts: i, updated_at: '2026-01-01T00:00:00+00:00' });
  }
};

test('記録は保存され、開き直しても残る', async () => {
  const server = new FakeServer();
  const d = device(server);
  assert.equal(await d.login(), true);
  assert.equal(d.status.email, 'a@example.com');
  d.addMachine({ id: 'm1', name: 'プレス' });
  d.addSet({ id: 's1' });
  assert.equal(d.status.pending, true);
  await d.synced();
  assert.equal(server.tables.sets.get('s1').user_id, A);
  const again = device(server, { store: d.store, state: { machines: [], sets: [], owner: A } });
  await again.start();
  await until(() => again.state.sets.length === 1);
  assert.deepEqual(again.state.sets[0], { id: 's1', machineId: 'm1', weight: 80, reps: 10, ts: 1 });
});

test('パスワード違いは false を返し、エラーを知らせる', async () => {
  const d = device(new FakeServer());
  await d.start();
  assert.equal(await d.cloud.signIn({ email: 'a@example.com', password: 'x' }), false);
  assert.equal(d.errors[0].code, 'invalid_credentials');
  await until(() => d.status?.phase === 'signedout');
});

test('ログインの更新に失敗して匿名で読んでしまっても、手元の記録を消さない', async () => {
  const server = new FakeServer(); seed(server, 3);
  const d = device(server);
  await d.login();
  const before = server.log.length;
  d.clients[0].auth.getSession = async () => ({ data: { session: null }, error: { message: 'Failed to fetch' } });
  const h = server.handle.bind(server);
  server.handle = async (i, n) => { await h(i, n); return new Response('[]', { status: 200 }); }; // 匿名には0件に見える
  d.fire('online');
  await sleep(200);
  assert.equal(server.log.length, before); // そもそも読みに行かない
  assert.equal(d.state.sets.length, 3);
});

test('電波が弱くて送れないときは、エラーを出さず「同期待ち」にする', async () => {
  const server = new FakeServer(); seed(server);
  const d = device(server);
  await d.login();
  const h = server.handle.bind(server);
  server.handle = async () => { throw new TypeError('Load failed'); };
  d.addSet({ id: 'weak' });
  await sleep(8000); // supabase-js が内部で再試行する(1+2+4秒)のを待つ
  assert.deepEqual([d.status.phase, d.status.pending, d.errors.length], ['ready', true, 0]);
  server.handle = h;
  d.fire('online');
  await d.synced();
  assert.ok(server.tables.sets.has('weak'));
});

test('キーが未設定なら、通信せずに知らせる', async () => {
  const server = new FakeServer();
  const d = device(server, { config: { url: 'https://x.supabase.co', anonKey: 'YOUR_SUPABASE_ANON_KEY' } });
  await d.start();
  assert.equal(d.status.phase, 'unconfigured');
  assert.equal(d.clients.length, 0);
});

test('オフラインの記録・編集・削除は、復帰したときに送られる', async () => {
  const server = new FakeServer(); seed(server, 2);
  const d = device(server);
  await d.login();
  d.online = false;
  d.addSet({ id: 'off1' });
  d.cloud.removeSet('s00000');
  d.cloud.upsertSet({ id: 's00001', machineId: 'm1', weight: 90, reps: 5, ts: 1 });
  await sleep(50);
  assert.equal(d.status.pending, true);
  assert.equal(server.tables.sets.has('off1'), false);
  d.goOnline();
  await d.synced();
  assert.deepEqual(ids(server.rows('sets')), ['off1', 's00001']);
  assert.equal(server.tables.sets.get('s00001').weight, 90);
});

test('圏外で起動しトークンも期限切れでも、記録は残り、復帰後に送られる', async () => {
  const server = new FakeServer(); seed(server);
  server.expiresIn = 1; // すぐ期限切れになる
  const d = device(server);
  await d.login();
  const off = device(server, { store: d.store, state: structuredClone(d.state), online: false });
  off.start();
  await sleep(50);
  assert.equal(off.cloud.signedIn, true);
  assert.notEqual(off.status.phase, 'signedout');
  assert.equal(off.status.email, 'a@example.com');
  off.addSet({ id: 'gym1' });
  assert.equal(off.status.pending, true);
  assert.equal(off.state.sets.length, 2);
  server.expiresIn = 3600;
  // supabase-js は更新の失敗を少しの間覚えているので、アプリを開き直した状態で確かめる
  const on = device(server, { store: d.store, state: structuredClone(off.state) });
  await on.start();
  await until(() => server.tables.sets.has('gym1'), '復帰後の送信');
  await on.synced();
  assert.deepEqual(ids(on.state.sets), ['gym1', 's00000']);
});

test('1000件を超えても、サーバーの1回の上限が小さくても、全件を読む', async () => {
  const server = new FakeServer(); seed(server, 2345); server.maxRows = 500;
  const d = device(server);
  await d.login();
  assert.equal(d.state.sets.length, 2345);
});

test('読み込みが途中で失敗したら、手元の記録を消さない', async () => {
  const server = new FakeServer(); seed(server, 1500);
  const d = device(server);
  await d.login();
  const h = server.handle.bind(server);
  server.handle = async (i, n) => (String(i).includes('id=gt.') ? new Response('{"message":"boom"}', { status: 500 }) : h(i, n));
  d.fire('online');
  await until(() => d.errors.length > 0, 'エラーの通知');
  assert.equal(d.state.sets.length, 1500);
});

test('読み込み中と送信中に追加した記録は消えない', async () => {
  const server = new FakeServer(); seed(server);
  const d = device(server);
  await d.login();
  let release; let held = 0;
  server.hold = () => { held++; return new Promise((r) => { const prev = release; release = () => { prev && prev(); r(); }; }); };
  d.fire('online');
  await until(() => held > 0);
  d.addSet({ id: 'mid1' });
  server.hold = null; release();
  await d.synced();
  await sleep(20);
  assert.deepEqual(ids(d.state.sets), ['mid1', 's00000']);

  // 送信中に同じ記録を直したら、直したほうが最後に残る
  release = null; held = 0;
  server.hold = (r) => (r.method === 'POST' && !held++ ? new Promise((ok) => { release = ok; }) : null);
  d.addSet({ id: 'x', weight: 10 });
  await until(() => release);
  d.cloud.upsertSet({ id: 'x', machineId: 'm1', weight: 20, reps: 10, ts: 1 });
  release();
  await d.synced();
  assert.equal(server.tables.sets.get('x').weight, 20);
  await until(() => d.state.sets.find((s) => s.id === 'x').weight === 20);
});

test('Firebase 版から更新した端末の記録は、初回ログインでクラウドに移る', async () => {
  const server = new FakeServer(); seed(server);
  const local = {
    owner: 'FirebaseUid28charsxxxxxxxxxx',
    machines: [{ id: 'm1', name: '古い名前', createdAt: 1, part: '', kind: 'strength' }],
    sets: [{ id: 'old1', machineId: 'm1', weight: 70, reps: 8, ts: 2 }],
  };
  const d = device(server, { state: local });
  await d.login();
  assert.equal(d.state.owner, A);
  assert.ok(server.tables.sets.has('old1'));
  assert.deepEqual(ids(d.state.sets), ['old1', 's00000']);
  assert.equal(server.tables.machines.get('m1').name, 'プレス'); // すでにある行は上書きしない
});

test('別アカウントの記録は取り込まない', async () => {
  const server = new FakeServer(); seed(server);
  const d = device(server);
  await d.login();
  const store = storage();
  const b = device(server, { store, state: structuredClone(d.state) });
  await b.login('b@example.com');
  assert.deepEqual(b.state.sets, []);
  assert.equal(server.rows('sets').length, 1);
});

test('競合: あとから操作したほうが残る', async () => {
  const server = new FakeServer(); seed(server);
  const d = device(server);
  await d.login();
  d.online = false;
  d.cloud.upsertSet({ id: 's00000', machineId: 'm1', weight: 50, reps: 1, ts: 0 });
  await sleep(20);
  Object.assign(server.tables.sets.get('s00000'), { weight: 99, updated_at: new Date(Date.now() + 5000).toISOString() });
  d.goOnline();
  await d.synced();
  assert.equal(server.tables.sets.get('s00000').weight, 99);
  await until(() => d.state.sets[0].weight === 99, '新しい値の表示');
});

test('1件が不正でも、残りは送られ、不正な記録も端末に残る', async () => {
  const server = new FakeServer(); seed(server);
  const d = device(server);
  await d.login();
  d.cloud.bulkUpsert([], [
    { id: 'ok1', machineId: 'm1', weight: 1, reps: 1, ts: 1 },
    { id: 'ng', machineId: 'm1', weight: 1, reps: 5000, ts: 1 },
    { id: 'ok2', machineId: 'm1', weight: 1, reps: 1, ts: 1 },
  ]);
  await until(() => server.tables.sets.has('ok2') && d.errors.length);
  assert.equal(server.tables.sets.has('ng'), false);
  assert.equal(d.status.pending, true);
  await until(() => ids(d.state.sets).includes('ng'));
});

test('マシンの削除は、記録も一緒に消す', async () => {
  const server = new FakeServer(); seed(server, 3);
  const d = device(server);
  await d.login();
  d.cloud.removeMachineAndSets('m1', ids(d.state.sets));
  await d.synced();
  assert.equal(server.rows('sets').length + server.rows('machines').length, 0);
});

test('他の端末の変更は、Realtime の合図で反映される', async () => {
  const server = new FakeServer(); seed(server);
  const a = device(server); const b = device(server);
  await a.login(); await b.login();
  a.addSet({ id: 'fromA' });
  await until(() => ids(b.state.sets).includes('fromA'), '別端末への反映');
});

test('ログアウトは、この端末だけ(他のアプリは巻き込まない)。未送信分は次のログインで送る', async () => {
  const server = new FakeServer(); seed(server);
  const d = device(server);
  await d.login();
  d.online = false;
  d.addSet({ id: 'unsent' });
  await sleep(20);
  await d.cloud.signOut();
  assert.equal(d.cloud.signedIn, false);
  assert.equal(d.status.phase, 'signedout');
  d.state = { machines: [], sets: [], owner: null };
  d.online = true;
  await d.cloud.signIn({ email: 'a@example.com', password: 'pw' });
  await d.synced();
  assert.ok(server.tables.sets.has('unsent'));
  await d.cloud.signOut();
  const out = server.log.filter((r) => r.path === '/auth/v1/logout');
  assert.ok(out.length && out.every((r) => r.search === '?scope=local'));
});

test('ログイン時に、当日の最新のメニューを渡す', async () => {
  const server = new FakeServer();
  const n = new Date();
  const date = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
  const menu = (id, dt, at) => server.tables.menus.set(id, { id, user_id: A, date: dt, items: [], source: 'Muse', created_at: at });
  menu('old', date, '2026-01-01T00:00:00Z'); menu('new', date, '2026-01-02T00:00:00Z'); menu('other', '2020-01-01', '2026-01-03T00:00:00Z');
  const d = device(server);
  await d.login();
  await until(() => d.menus.length);
  assert.ok(d.menus.every((m) => m.id === 'new'));
});
