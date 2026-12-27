import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeServer } from './helpers/fake-supabase.mjs';
import { prepare, totals, run } from '../scripts/migrate-export.mjs';

const data = () => ({
  machines: [{ id: 'm1', name: 'プレス', createdAt: 1, part: '脚', kind: 'strength' }, { id: 'm2', name: 'ラン', kind: 'cardio' }],
  sets: [
    { id: 's1', machineId: 'm1', weight: 82.5, reps: 10, ts: 1 },
    { id: 's2', machineId: 'm1', weight: 0.1, reps: 3, ts: 2 },
    { id: 's3', machineId: 'm2', distance: 1.5, calories: 100, ts: 3 },
  ],
});
const go = async (server, json, extra = {}) => {
  const file = join(mkdtempSync(join(tmpdir(), 'gymlog-')), 'export.json');
  writeFileSync(file, JSON.stringify(json));
  const lines = [];
  const ok = await run({ file, url: 'https://fake.supabase.co', key: 'k', email: 'a@example.com', password: 'pw', fetch: server.handle.bind(server), log: (l) => lines.push(l), ...extra });
  return { ok, text: lines.join('\n') };
};
const posts = (s) => s.log.filter((r) => r.method === 'POST' && r.path.startsWith('/rest'));

test('総負荷量は、小数の誤差なしで合計する', () => {
  assert.deepEqual(totals(data().sets), { count: 3, volume: 82530 }); // 825.30kg
});

test('投入して、件数と総負荷量の一致を確かめる。2回流しても増えず、既存の行を上書きしない', async () => {
  const server = new FakeServer();
  const r = await go(server, data());
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /825\.3/);
  assert.equal(server.rows('sets').length, 3);
  server.tables.machines.get('m1').name = 'アプリで変えた名前';
  assert.equal((await go(server, data())).ok, true);
  assert.equal(server.rows('sets').length, 3);
  assert.equal(server.tables.machines.get('m1').name, 'アプリで変えた名前');
});

test('1000件を超える記録も照合できる', async () => {
  const server = new FakeServer(); server.maxRows = 700;
  const json = data();
  json.sets = Array.from({ length: 2500 }, (_, i) => ({ id: `s${i}`, machineId: 'm1', weight: 10, reps: 1, ts: i }));
  const r = await go(server, json);
  assert.equal(r.ok, true, r.text);
  assert.equal(server.rows('sets').length, 2500);
});

test('サーバー側の内容が違えば、不一致として false を返す', async () => {
  const server = new FakeServer();
  await go(server, data());
  server.tables.sets.get('s1').weight = 80;
  const r = await go(server, data());
  assert.equal(r.ok, false);
  assert.match(r.text, /不一致/);
});

test('不正な行や重複したIDがあれば、何も送らない', async () => {
  for (const bad of [{ reps: 0 }, { weight: 2001 }, { weight: null }, { distance: 1, calories: 1 }, { ts: null }, { id: 's2' }]) {
    const server = new FakeServer();
    const json = data();
    Object.assign(json.sets[0], bad);
    const r = await go(server, json);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.equal(posts(server).length, 0);
  }
  const json = data(); json.machines[0].name = 'あ'.repeat(41);
  assert.equal(prepare(json).errors.length, 1);
});

test('削除済みのマシンの記録は、代わりのマシンを作って残す', async () => {
  const server = new FakeServer();
  const json = data(); json.machines.shift();
  const r = await go(server, json);
  assert.equal(r.ok, true, r.text);
  assert.match(server.tables.machines.get('m1').name, /削除済み/);
  assert.match(r.text, /削除済み/);
});

test('確認だけのときは、何も書かない', async () => {
  const server = new FakeServer();
  assert.equal((await go(server, data(), { dryRun: true })).ok, true);
  assert.equal(posts(server).length, 0);
});

test('ログインできなければ止まり、パスワードを表示しない', async () => {
  const server = new FakeServer();
  await assert.rejects(go(server, data(), { password: 'secret-x' }), (e) => /ログイン/.test(e.message) && !e.message.includes('secret-x'));
});
