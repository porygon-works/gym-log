// マイグレーションと RLS を、組み込みの Postgres(PGlite)で確かめる。本番には接続しない。
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const dir = new URL('../supabase/migrations/', import.meta.url);
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
let db;

// Data API と同じように、役割とログイン中のユーザーを切り替えて実行する
const as = (user, sql, params, role = 'authenticated') => db.transaction(async (tx) => {
  await tx.query("select set_config('test.uid', $1, true)", [user ?? '']);
  await tx.exec(`set local role ${role}`);
  return tx.query(sql, params);
});

before(async () => {
  db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    grant usage on schema auth to anon, authenticated;
    create publication supabase_realtime;
    insert into auth.users values ('${A}'), ('${B}');`);
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (let i = 0; i < 2; i++) for (const f of files) await db.exec(readFileSync(new URL(f, dir), 'utf8')); // 2回流しても壊れない
  await as(A, "insert into gym.machines(id,user_id,name) values ('a1',$1,'プレス')", [A]);
  await as(A, "insert into gym.sets(id,user_id,machine_id,weight,reps,ts) values ('s1',$1,'a1',80,10,1)", [A]);
  await as(A, "insert into gym.menus(user_id,date,items) values ($1,'2026-12-26','[]')", [A]);
  await as(A, "insert into gym.proposals_log(user_id,date) values ($1,'2026-12-26')", [A]);
});

for (const t of ['machines', 'sets', 'menus', 'proposals_log']) {
  test(`${t}: 本人には見え、他人には見えず、書き換えも削除もできない`, async () => {
    assert.equal((await as(A, `select * from gym.${t}`)).rows.length, 1);
    assert.equal((await as(B, `select * from gym.${t}`)).rows.length, 0);
    assert.equal((await as(B, `update gym.${t} set user_id = user_id`)).affectedRows, 0);
    assert.equal((await as(B, `delete from gym.${t}`)).affectedRows, 0);
    assert.equal((await as(A, `select * from gym.${t}`)).rows.length, 1);
  });
  test(`${t}: anon は読めない`, async () => {
    await assert.rejects(as(null, `select * from gym.${t}`, [], 'anon'), /permission denied/);
  });
}

test('他人の名義では追加できない', async () => {
  await assert.rejects(as(B, "insert into gym.machines(id,user_id,name) values ('x',$1,'x')", [A]), /row-level security/);
});

test('筋トレと有酸素の混在、範囲外の値は拒否する', async () => {
  const add = (cols, vals) => as(A, `insert into gym.sets(id,user_id,machine_id,ts,${cols}) values (gen_random_uuid()::text,'${A}','a1',1,${vals})`);
  await assert.rejects(add('weight,reps,distance,calories', '1,1,1,1'), /check/);
  await assert.rejects(add('weight,reps', '2001,1'), /check/);
  await assert.rejects(add('weight,reps', '1,0'), /check/);
  await assert.rejects(add('distance,calories', '1,20001'), /check/);
  await add('distance,calories', '0,0');
});

test('Realtime の配信対象に machines と sets が入っている', async () => {
  const r = await db.query("select tablename from pg_publication_tables where pubname='supabase_realtime' and schemaname='gym' order by 1");
  assert.deepEqual(r.rows.map((x) => x.tablename), ['machines', 'sets']);
});
