#!/usr/bin/env node
// アプリの「書き出し」の JSON(全記録)を gym スキーマに入れ、件数と総負荷量(重量×回数の合計)を照合する。
// 使い方は README の「既存の記録を移す」を参照。service_role キーは使わず、本人としてログインして入れる。
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import core from '../cloud-core.js';

const PAGE = 1000;
const BATCH = 400;
const within = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** 移せる形にそろえる。DB の制約に合わない行は errors に入れる */
export function prepare(json) {
  const errors = [];
  const machines = [];
  const sets = [];
  const orphans = [];
  const unique = (list, kind) => {
    const seen = new Set();
    for (const x of list) {
      if (!x || typeof x.id !== 'string' || !x.id) errors.push(`${kind}: ID がありません`);
      else if (seen.has(x.id)) errors.push(`${kind} ${x.id}: ID が重複しています`);
      else seen.add(x.id);
    }
    return seen;
  };
  if (!json || !Array.isArray(json.machines) || !Array.isArray(json.sets)) return { machines, sets, orphans, errors: ['アプリの書き出しファイルではありません'] };

  const known = unique(json.machines, 'マシン');
  json.machines.forEach((m, i) => {
    if (!m) return;
    const len = typeof m.name === 'string' ? [...m.name].length : 0;
    if (len < 1 || len > 40) errors.push(`マシン ${m.id}: 名前は1〜40文字にしてください`);
    else if ([...String(m.part || '')].length > 10) errors.push(`マシン ${m.id}: 部位が長すぎます`);
    else machines.push({ ...m, createdAt: Number.isFinite(m.createdAt) ? m.createdAt : i });
  });

  unique(json.sets, '記録');
  for (const s of json.sets) {
    if (!s) continue;
    const strength = s.weight != null || s.reps != null;
    const cardio = s.distance != null || s.calories != null;
    const ok = typeof s.machineId === 'string' && s.machineId && Number.isFinite(s.ts) && strength !== cardio
      && (strength ? within(s.weight, 0, 2000) && within(s.reps, 1, 1000) && Number.isInteger(s.reps)
        : within(s.distance, 0, 1000) && within(s.calories, 0, 20000));
    if (!ok) { errors.push(`記録 ${s.id}: 値が不正です ${JSON.stringify(s)}`); continue; }
    sets.push(s);
    if (!known.has(s.machineId)) {
      known.add(s.machineId);
      orphans.push(s.machineId);
      machines.push(core.lostMachine(s));
    }
  }
  return { machines, sets, orphans, errors };
}

/** volume は 0.01kg 単位の整数(小数の誤差を避ける) */
export const totals = (sets) => ({
  count: sets.length,
  volume: sets.reduce((sum, s) => sum + (s.weight == null ? 0 : Math.round(Number(s.weight) * 100) * s.reps), 0),
});
const show = (t) => `${t.count}件 / 総負荷量 ${t.volume / 100}kg`;

export async function run({ file, url, key, email, password, dryRun = false, fetch = globalThis.fetch, log = console.log }) {
  const { machines, sets, orphans, errors } = prepare(JSON.parse(readFileSync(file, 'utf8')));
  if (errors.length) {
    log(`移せない行が ${errors.length} 件あるため、何も送らずに止めました:`);
    errors.slice(0, 20).forEach((e) => log(`  ${e}`));
    return false;
  }
  const want = totals(sets);
  log(`書き出しファイル: マシン ${machines.length - orphans.length}件、記録 ${show(want)}`);
  if (orphans.length) log(`マシンが削除済みの記録があるため、代わりのマシン「削除済み …」を ${orphans.length}件 作ります`);

  const auth = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  if (!auth.ok) throw new Error(`ログインできませんでした(${auth.status})。メール、パスワード、キーを確認してください`);
  const { access_token: token, user } = await auth.json();

  const rest = async (path, init = {}) => {
    const r = await fetch(`${url}/rest/v1/${path}`, {
      ...init,
      headers: { apikey: key, Authorization: `Bearer ${token}`, 'Accept-Profile': 'gym', 'Content-Profile': 'gym', 'Content-Type': 'application/json', ...init.headers },
    });
    if (!r.ok) throw new Error(`${path.split('?')[0]}: ${r.status} ${(await r.text()).slice(0, 300)}`);
    return r;
  };
  const readAll = async (table, cols) => {
    const rows = [];
    for (;;) {
      const after = rows.length ? `&id=gt.${encodeURIComponent(rows[rows.length - 1].id)}` : '';
      const page = await (await rest(`${table}?select=${cols}&order=id&limit=${PAGE}${after}`)).json();
      if (!page.length) return rows;
      rows.push(...page);
    }
  };
  const setCols = 'id,machine_id,weight,reps,distance,calories,ts';
  const before = await readAll('sets', setCols);
  log(`投入前のクラウド: 記録 ${show(totals(before))}`);
  if (dryRun) { log('確認だけなので、書き込みはしていません'); return true; }

  // すでにある行は変えない(アプリ側で直した内容を、古い書き出しで上書きしないため)
  const insert = async (table, rows) => {
    for (let i = 0; i < rows.length; i += BATCH) {
      await rest(`${table}?on_conflict=id`, {
        method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: JSON.stringify(rows.slice(i, i + BATCH)),
      });
    }
  };
  const now = Date.now();
  await insert('machines', machines.map((m) => core.machineRow(m, user.id, now)));
  await insert('sets', sets.map((s) => core.setRow(s, user.id, now)));

  const after = new Map((await readAll('sets', setCols)).map((r) => [r.id, r]));
  const have = new Set((await readAll('machines', 'id')).map((r) => r.id));
  const got = totals(sets.map((s) => after.get(s.id)).filter(Boolean));
  log(`投入後のクラウド: 記録 ${show(totals([...after.values()]))}(うち書き出しファイルの分 ${show(got)})`);
  const same = (s) => {
    const r = after.get(s.id);
    return !!r && r.machine_id === s.machineId && Number(r.ts) === Math.trunc(s.ts)
      && ['weight', 'reps', 'distance', 'calories'].every((k) => (s[k] == null ? r[k] == null : Number(r[k]) === s[k]));
  };
  const diff = sets.filter((s) => !same(s)).map((s) => s.id);
  const lost = machines.filter((m) => !have.has(m.id)).map((m) => m.id);
  const ok = !diff.length && !lost.length && got.count === want.count && got.volume === want.volume;
  log(ok ? '照合: 一致しました' : `照合: 不一致です(記録 ${diff.length}件: ${diff.slice(0, 10).join(', ')} / マシン ${lost.length}件)。アプリで編集した記録なら問題ありません`);
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith('--'));
  const w = {};
  new Function('window', readFileSync(new URL('../supabase-config.js', import.meta.url), 'utf8'))(w);
  const cfg = w.GYMLOG_SUPABASE_CONFIG;
  const { GYMLOG_EMAIL: email, GYMLOG_PASSWORD: password } = process.env;
  if (!file || !email || !password) {
    console.error('使い方: GYMLOG_EMAIL=… GYMLOG_PASSWORD=… node scripts/migrate-export.mjs <書き出した.json> [--dry-run]');
    process.exit(2);
  }
  if (core.checkConfig(cfg) !== 'ok') { console.error('supabase-config.js に anon(publishable)キーを設定してください'); process.exit(2); }
  try {
    process.exitCode = (await run({ file, url: cfg.url, key: cfg.anonKey, email, password, dryRun: args.includes('--dry-run') })) ? 0 : 1;
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
