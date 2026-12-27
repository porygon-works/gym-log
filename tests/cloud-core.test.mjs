import { test } from 'node:test';
import assert from 'node:assert/strict';
import core from '../cloud-core.js';

const U = '11111111-1111-4111-8111-111111111111';
const AT = Date.parse('2026-12-26T00:00:00Z');

test('マシンと記録は、DBの行にして戻しても同じ内容になる', () => {
  const m = { id: 'm1', name: 'プレス', part: '脚', kind: 'strength', createdAt: 5 };
  const row = core.machineRow(m, U, AT);
  assert.deepEqual(row, { id: 'm1', user_id: U, name: 'プレス', part: '脚', kind: 'strength', created_at: 5, updated_at: '2026-12-26T00:00:00.000Z' });
  assert.deepEqual(core.rowToMachine(row), m);
  const s = { id: 's1', machineId: 'm1', weight: 82.5, reps: 10, ts: 9 };
  assert.deepEqual(core.rowToSet(core.setRow(s, U, AT)), s);
  const c = { id: 's2', machineId: 'm2', distance: 0, calories: 100, ts: 9 };
  const cr = core.setRow(c, U, AT);
  assert.equal(cr.weight, null);
  assert.equal(cr.reps, null);
  assert.deepEqual(core.rowToSet(cr), c);
});

test('古い記録で部位や作成時刻がなくても、DBの制約を満たす値になる', () => {
  const row = core.machineRow({ id: 'm', name: 'x' }, U, AT);
  assert.deepEqual([row.part, row.kind, row.created_at], ['', 'strength', 0]);
});

test('未送信の操作は、サーバーの写しに重ねて見せる', () => {
  const items = [{ id: 'a', v: 1 }, { id: 'b', v: 1 }];
  const ops = [
    { kind: 'sets', id: 'a', type: 'delete' },
    { kind: 'sets', id: 'b', type: 'upsert', item: { id: 'b', v: 2 } },
    { kind: 'sets', id: 'c', type: 'upsert', item: { id: 'c', v: 3 } },
    { kind: 'machines', id: 'd', type: 'upsert', item: { id: 'd' } },
  ];
  assert.deepEqual(core.applyOutbox('sets', items, ops), [{ id: 'b', v: 2 }, { id: 'c', v: 3 }]);
});

test('設定: 仮の値は未設定、秘密のキーは拒否する', () => {
  const url = 'https://x.supabase.co';
  const jwt = (role) => `h.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.s`;
  assert.equal(core.checkConfig(null), 'unconfigured');
  assert.equal(core.checkConfig({ url, anonKey: 'YOUR_SUPABASE_ANON_KEY' }), 'unconfigured');
  assert.equal(core.checkConfig({ url, anonKey: '' }), 'unconfigured');
  assert.equal(core.checkConfig({ url, anonKey: jwt('anon') }), 'ok');
  assert.equal(core.checkConfig({ url, anonKey: 'sb_publishable_x' }), 'ok');
  assert.equal(core.checkConfig({ url, anonKey: jwt('service_role') }), 'secret');
  assert.equal(core.checkConfig({ url, anonKey: 'sb_secret_x' }), 'secret');
});

test('行そのものの不正と、通信・権限の問題を区別する', () => {
  assert.equal(core.isRowError({ code: '23514' }), true);
  assert.equal(core.isRowError({ code: '22P02' }), true);
  assert.equal(core.isRowError({ code: '42501', message: 'new row violates row-level security policy' }), true);
  assert.equal(core.isRowError({ code: '42501', message: 'permission denied for schema gym' }), false);
  assert.equal(core.isRowError({ code: 'PGRST301', message: 'JWT expired' }), false);
  assert.equal(core.isRowError({ message: 'fetch failed' }), false);
});

test('メニュー: 読める種目だけを、アプリの形にそろえる', () => {
  const row = { date: '2026-12-26', items: [
    { name: 'プレス', weight: 80, reps: 15, sets: 3 },
    { name: '懸垂', weight: 0, reps: '8' },
    { name: 'ラン', distance: 1.5, calories: 100 },
    { name: 'バイク', distance: 5 },
    { name: '', weight: 1, reps: 1 }, { name: 'だめ' }, null,
  ] };
  assert.deepEqual(core.menuFromRow(row), { date: '2026-12-26', items: [
    { name: 'プレス', weight: 80, reps: 15, sets: 3 },
    { name: '懸垂', weight: 0, reps: 8, sets: 1 },
    { name: 'ラン', distance: 1.5, calories: 100 },
    { name: 'バイク', distance: 5 },
  ] });
  assert.equal(core.menuFromRow({ date: '2026-12-26', items: {} }), null);
  assert.equal(core.menuFromRow({ date: '2026-12-26', items: [] }), null);
});

test('メニュー: 手動の編集より新しい、未適用の行だけを反映する', () => {
  const row = { id: 'n1', date: '2026-12-26', created_at: '2026-12-26T01:00:00Z' };
  const t = Date.parse(row.created_at);
  assert.equal(core.shouldApplyMenu(row, {}), true);
  assert.equal(core.shouldApplyMenu(row, { menuCloudId: 'n1' }), false);
  assert.equal(core.shouldApplyMenu(row, { menuEdit: { date: '2026-12-26', at: t + 1 } }), false);
  assert.equal(core.shouldApplyMenu(row, { menuEdit: { date: '2026-12-26', at: t - 1 } }), true);
  // 前日のメニューを直しただけなら、今日のメニューは反映する
  assert.equal(core.shouldApplyMenu(row, { menuEdit: { date: '2026-12-25', at: t + 1 } }), true);
});
