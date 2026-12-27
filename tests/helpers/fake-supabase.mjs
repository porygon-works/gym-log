// メモリ上の Supabase の代用品。本物の supabase-js をつなぎ、送る中身・権限・オフラインを確かめる。
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import core from '../../cloud-core.js';

const src = readFileSync(new URL('../../cloud.js', import.meta.url), 'utf8');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(cond, what = '条件', ms = 5000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`時間切れ: ${what}`);
    await sleep(5);
  }
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const reply = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export class FakeServer {
  constructor() {
    this.users = { 'a@example.com': '11111111-1111-4111-8111-111111111111', 'b@example.com': '22222222-2222-4222-8222-222222222222' };
    this.tables = { machines: new Map(), sets: new Map(), menus: new Map() };
    this.log = [];
    this.channels = new Set();
    this.maxRows = 1000;
    this.expiresIn = 3600;
    this.hold = null; // (req) => Promise : 応答を途中で止めるため
  }

  rows(t) { return [...this.tables[t].values()]; }
  notify() { for (const c of [...this.channels]) c.fire(); }

  session(uid, email) {
    const exp = Math.floor(Date.now() / 1000) + this.expiresIn;
    return {
      access_token: `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uid, role: 'authenticated', exp })}.c2ln`,
      token_type: 'bearer', expires_in: this.expiresIn, expires_at: exp, refresh_token: `r-${email}`,
      user: { id: uid, email, aud: 'authenticated', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
    };
  }

  bad(t, row) {
    if (t === 'machines') return row.name.length < 1 || row.name.length > 40 ? { code: '23514', message: 'check' } : null;
    if (!this.tables.machines.has(row.machine_id)) return { code: '23503', message: 'foreign key' };
    const st = row.weight != null && row.reps > 0 && row.reps <= 1000 && row.weight <= 2000 && row.distance == null && row.calories == null;
    const ca = row.distance != null && row.calories != null && row.weight == null && row.reps == null;
    return st || ca ? null : { code: '23514', message: 'check' };
  }

  async handle(input, init = {}) {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : null;
    const req = { path: url.pathname, search: url.search, method, headers, body };
    this.log.push(req);
    if (this.hold) await this.hold(req);

    if (url.pathname === '/auth/v1/token') {
      const email = body.email || String(body.refresh_token).slice(2);
      const uid = this.users[email];
      if (!uid || (body.email && body.password !== 'pw')) return reply(400, { code: 'invalid_credentials', error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      return reply(200, this.session(uid, email));
    }
    if (url.pathname === '/auth/v1/logout') return reply(204);

    const t = url.pathname.replace('/rest/v1/', '');
    const table = this.tables[t];
    if (headers.get(method === 'GET' ? 'accept-profile' : 'content-profile') !== 'gym') return reply(406, { code: 'PGRST106', message: 'schema' });
    let uid = null;
    try { uid = JSON.parse(Buffer.from(headers.get('authorization').split('.')[1], 'base64url')).sub; } catch { /* anon */ }
    if (!uid) return reply(401, { code: '42501', message: 'permission denied for schema gym' });

    if (method === 'POST') {
      const list = [].concat(body);
      const added = [];
      for (const row of list) { // 1件でもだめなら、まとめて取り消す
        const old = table.get(row.id);
        const err = row.user_id !== uid || (old && old.user_id !== uid) ? { code: '42501', message: 'row-level security' } : this.bad(t, row);
        if (err) return reply(err.code === '23503' ? 409 : 400, err);
        added.push(row);
      }
      const ignore = /ignore-duplicates/.test(headers.get('prefer') || '');
      for (const row of added) if (!ignore || !table.has(row.id)) table.set(row.id, { ...table.get(row.id), ...row });
      this.notify();
      return reply(201);
    }

    let rows = this.rows(t).filter((r) => r.user_id === uid);
    for (const [k, v] of url.searchParams) {
      if (k === 'select' || k === 'order' || k === 'limit') continue;
      const [, op, arg] = v.match(/^(\w+)\.(.*)$/s);
      if (op === 'eq') rows = rows.filter((r) => String(r[k]) === arg);
      else if (op === 'gt') rows = rows.filter((r) => String(r[k]) > arg);
      else if (op === 'in') { const set = new Set(arg.slice(1, -1).split(',').map((x) => x.replace(/^"|"$/g, ''))); rows = rows.filter((r) => set.has(String(r[k]))); }
      else throw new Error(`未対応: ${op}`);
    }
    if (method === 'DELETE') {
      for (const r of rows) {
        table.delete(r.id);
        if (t === 'machines') for (const s of this.rows('sets')) if (s.machine_id === r.id) this.tables.sets.delete(s.id);
      }
      this.notify();
      return reply(204);
    }
    const order = url.searchParams.get('order');
    if (order) {
      const [k, dir] = order.split('.');
      rows.sort((x, y) => (String(x[k]) < String(y[k]) ? -1 : 1) * (dir === 'desc' ? -1 : 1));
    }
    const limit = Number(url.searchParams.get('limit')) || Infinity;
    return reply(200, rows.slice(0, Math.min(limit, this.maxRows)));
  }
}

export function storage(init = {}) {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), map: m };
}

// 1台のスマホ。store を渡すと、同じ端末でアプリを開き直したことになる
export function device(server, { store = storage(), state = { machines: [], sets: [], owner: null }, online = true, config } = {}) {
  const listeners = {};
  const target = { addEventListener: (ev, f) => (listeners[ev] ||= []).push(f) };
  const d = { store, state, online, errors: [], menus: [], status: null, statuses: [], clients: [], remoteCalls: 0 };
  const navigator = { get onLine() { return d.online; } };
  const document = { ...target, visibilityState: 'visible' };
  const window = {
    ...target,
    GymCloudCore: core,
    GYMLOG_SUPABASE_CONFIG: config || { url: 'https://fake.supabase.co', anonKey: 'sb_publishable_test' },
    supabase: {
      createClient: (url, key, opts) => {
        const c = createClient(url, key, {
          ...opts,
          auth: { ...opts.auth, storage: store },
          global: { fetch: (i, n) => (d.online ? server.handle(i, n) : Promise.reject(new TypeError('Failed to fetch'))) },
        });
        c.channel = () => {
          const ch = {
            cbs: [],
            on(_e, _f, cb) { this.cbs.push(cb); return this; },
            subscribe(cb) { this.sub = cb; server.channels.add(this); setTimeout(() => cb('SUBSCRIBED'), 0); return this; },
            fire() { if (d.online) this.cbs.forEach((f) => f({})); },
          };
          d.channel = ch;
          return ch;
        };
        c.removeChannel = async (ch) => { server.channels.delete(ch); };
        d.clients.push(c);
        return c;
      },
    },
  };
  const hooks = {
    getLocal: () => d.state,
    dropLocal: () => { d.state = { machines: [], sets: [], owner: null }; },
    setOwner: (id) => { d.state.owner = id; },
    onStatus: (s) => { d.status = s; d.statuses.push(s); },
    onError: (e) => d.errors.push(e),
    onRemote: (kind, items) => { d.remoteCalls++; d.state[kind] = items; },
    onMenu: (row) => d.menus.push(row),
  };
  const timer = (f, ms) => { const t = setTimeout(f, ms); if (ms >= 3000) t.unref(); return t; }; // 長い待ちで、テストの終了を遅らせない
  new Function('window', 'document', 'navigator', 'localStorage', 'setTimeout', src)(window, document, navigator, store, timer);
  d.cloud = window.GymCloud;
  d.start = () => d.cloud.init(hooks);
  d.fire = (ev) => (listeners[ev] || []).forEach((f) => f());
  d.goOnline = () => { d.online = true; d.fire('online'); };
  d.login = async (email = 'a@example.com') => {
    await d.start();
    const ok = await d.cloud.signIn({ email, password: 'pw' });
    await d.synced();
    return ok;
  };
  d.synced = () => until(() => d.status && d.status.phase === 'ready' && !d.status.pending, `同期(${JSON.stringify(d.status)} ${d.errors.map((e) => e.message)})`);
  // アプリと同じく、画面のデータに入れてから Cloud に渡す
  d.addMachine = (m) => { const x = { part: '', kind: 'strength', createdAt: 1, ...m }; d.state.machines.push(x); d.cloud.upsertMachine(x); };
  d.addSet = (s) => { const x = { machineId: 'm1', weight: 80, reps: 10, ts: 1, ...s }; d.state.sets.push(x); d.cloud.upsertSet(x); };
  d.close = () => { d.clients.forEach((c) => c.auth.stopAutoRefresh()); if (d.channel) server.channels.delete(d.channel); };
  return d;
}
