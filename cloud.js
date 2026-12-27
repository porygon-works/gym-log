// Supabase (Auth + Postgres の gym スキーマ) によるクラウド同期。
// SDK は初回だけネットから読み込む。読み込めなくても、アプリ本体はローカル保存だけで動く。
//
// しくみ: 端末での変更は、まず「未送信箱」(localStorage)に入れてから、順番に送る。
// 画面に出す記録は、サーバーの写し(mirror)に、未送信箱の内容を重ねたもの。
(() => {
  'use strict';

  const Core = window.GymCloudCore;
  const SDK = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/dist/umd/supabase.js';
  const SDK_HASH = 'sha384-8iyj9fdzaHyaEbnrpV+/XO7DfQDpyCLUCXjvf8ZUSCdo2V6Tl2aFEkgp+PKsaN+p';
  const AUTH_KEY = 'gymlog.auth'; // 同じドメインにある他のアプリのログインと混ざらないように分ける
  const ACCOUNT_KEY = 'gymlog.account'; // この端末でログインした人 { id, email }。圏外で起動しても誰の記録か分かるように残す
  const OUTBOX_KEY = 'gymlog.outbox.'; // + ユーザーID
  const READ_MAX = 1000;
  const WRITE_MAX = 400;
  const ID_MAX = 100; // id を URL に並べて問い合わせるときの上限
  const RETRY_MS = 30000;
  const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const KINDS = {
    machines: { toRow: Core.machineRow, toItem: Core.rowToMachine },
    sets: { toRow: Core.setRow, toItem: Core.rowToSet },
  };

  let hooks = null;
  let client = null;
  let user = null; // ログインが確認できている人(圏外で確認できない間は null)
  let gen = 0; // ログインする人が変わるたびに増やし、前の人の処理の続きを捨てる
  let mirror = null; // { machines: Map(id → 行), sets: Map }
  let channel = null;
  let status = { phase: 'loading', email: '', pending: false };

  function setStatus(patch) {
    status = { ...status, ...patch };
    if (hooks) hooks.onStatus({ ...status });
  }

  function loadScript(src, integrity) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.integrity = integrity;
      s.crossOrigin = 'anonymous'; // Service Worker でキャッシュできるようにする
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error(`load failed: ${src}`)); };
      document.head.append(s);
    });
  }

  function readJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch (e) { return fallback; }
  }
  const account = () => readJson(ACCOUNT_KEY, null);

  /* ---------- 未送信箱: { kind, id, type, item, at, base, rev, failed } ---------- */
  // base は、操作したときに見ていたサーバーの行の updated_at(分からなければ undefined)
  const unsaved = new Map(); // 保存領域がいっぱいで書けなかった未送信箱(ユーザーID → 操作)。送り終わるまでメモリに持つ
  const outbox = (uid) => unsaved.get(uid) || readJson(OUTBOX_KEY + uid, []);
  function writeOutbox(uid, ops) {
    try {
      localStorage.setItem(OUTBOX_KEY + uid, JSON.stringify(ops));
      unsaved.delete(uid);
    } catch (e) {
      if (!unsaved.has(uid)) hooks.onError(e);
      unsaved.set(uid, ops);
    }
  }
  const removeOps = (uid, ops) => {
    const revs = new Set(ops.map((o) => o.rev)); // 送信中に同じ記録が直されていたら rev が変わるので、残る
    writeOutbox(uid, outbox(uid).filter((o) => !revs.has(o.rev)));
  };

  let revCount = 0;
  function enqueue(uid, changes) {
    const at = Date.now();
    const map = new Map(outbox(uid).map((o) => [`${o.kind}/${o.id}`, o]));
    for (const c of changes) {
      const item = c.item && { ...c.item };
      const prev = map.get(`${c.kind}/${c.id}`);
      const seen = user && user.id === uid && mirror && mirror[c.kind].get(c.id);
      const base = prev ? prev.base : seen ? seen.updated_at : undefined;
      map.set(`${c.kind}/${c.id}`, { ...c, item, at, base, rev: `${at}-${Math.random().toString(36).slice(2)}-${++revCount}` });
    }
    writeOutbox(uid, [...map.values()]);
  }

  // アプリからの変更。ログインしたことのある端末なら、圏外でも未送信箱に入れる
  function change(changes) {
    const who = account();
    // 別のタブでログアウトされていても、手元に残っている記録の持ち主の分として残す
    const owner = hooks && hooks.getLocal().owner;
    const uid = who ? who.id : owner && UUID.test(owner) ? owner : null;
    if (!uid || !changes.length) return;
    enqueue(uid, changes);
    setStatus({ pending: true });
    scheduleEmit();
    sync();
  }
  const upsertOp = (kind) => (item) => ({ kind, id: item.id, type: 'upsert', item });
  const deleteOp = (kind) => (id) => ({ kind, id, type: 'delete' });

  /* ---------- 画面への反映 ---------- */
  function emit() {
    if (!user || !mirror) return;
    const ops = outbox(user.id);
    for (const kind of Object.keys(KINDS)) {
      hooks.onRemote(kind, Core.applyOutbox(kind, [...mirror[kind].values()].map(KINDS[kind].toItem), ops));
    }
  }
  let emitTimer = 0;
  function scheduleEmit() {
    clearTimeout(emitTimer);
    emitTimer = setTimeout(emit, 0); // アプリ側の処理が終わってから反映する
  }

  /* ---------- 通信 ---------- */
  const STALE = new Error('stale');
  const isOffline = (e) => navigator.onLine === false || /fetch|network|load failed/i.test(e.message || '');
  async function run(query, g) {
    const { data, error } = await query;
    if (g !== gen) throw STALE;
    if (error) throw error;
    return data;
  }

  // ログインを更新できていないと、supabase-js は匿名で読みに行き、0件に見えることがある。
  // それで手元の記録を消さないよう、読む前と読んだ後に、本人としてログインできているか確かめる
  async function assertSession(uid, g) {
    const { data } = await client.auth.getSession();
    if (g !== gen) throw STALE;
    if (!data.session || data.session.user.id !== uid) throw new Error('network: no session');
  }

  // 全件を読む。件数の上限で切れないよう、空になるまで id 順に続きを読む
  async function readAll(kind, g) {
    const rows = new Map();
    for (let last = null; ;) {
      let q = client.from(kind).select('*').order('id').limit(READ_MAX);
      if (last !== null) q = q.gt('id', last);
      const page = await run(q, g);
      if (!page.length) return rows;
      for (const r of page) rows.set(r.id, r);
      last = page[page.length - 1].id;
    }
  }

  const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

  async function pull(uid, g) {
    const [machines, sets] = await Promise.all([readAll('machines', g), readAll('sets', g)]);
    await assertSession(uid, g);
    const local = hooks.getLocal();
    if (local.owner !== uid) {
      // この端末で初めてのログイン: 手元の記録のうち、クラウドにないものを移す。
      // Firebase 版の利用者ID(UUID ではない)は、本人の以前の記録として扱う
      if (local.owner && UUID.test(local.owner)) {
        hooks.dropLocal(); // 別アカウントの記録は取り込まない
      } else {
        const queued = new Set(outbox(uid).map((o) => `${o.kind}/${o.id}`));
        // 記録だけが残っている(マシンが削除済みの)ものは、代わりのマシンを作らないと保存できない
        const known = new Set([...machines.keys(), ...local.machines.map((m) => m.id)]);
        const lost = new Map(local.sets.filter((s) => !known.has(s.machineId)).map((s) => [s.machineId, Core.lostMachine(s)]));
        enqueue(uid, [
          ...[...lost.values()].map(upsertOp('machines')),
          ...local.machines.filter((m) => !machines.has(m.id)).map(upsertOp('machines')),
          ...local.sets.filter((s) => !sets.has(s.id)).map(upsertOp('sets')),
        ].filter((o) => !queued.has(`${o.kind}/${o.id}`)));
      }
      // 未送信箱を端末に保存できていなければ、送り終わるまで「移行済み」にしない(途中で閉じても、次にやり直せる)
      if (!unsaved.has(uid)) hooks.setOwner(uid);
    }
    mirror = { machines, sets };
    emit();
  }

  // 1かたまりを書き込む。不正な行が混ざっていたら1件ずつ送り、だめな行だけを残す
  async function write(uid, kind, type, ops, g) {
    const rows = ops.map((o) => (type === 'upsert' ? KINDS[kind].toRow(o.item, uid, o.at) : null));
    try {
      await run(type === 'upsert'
        ? client.from(kind).upsert(rows)
        : client.from(kind).delete().in('id', ops.map((o) => o.id)), g);
    } catch (e) {
      if (!Core.isRowError(e)) throw e;
      if (ops.length > 1) {
        for (const op of ops) await write(uid, kind, type, [op], g);
        return;
      }
      writeOutbox(uid, outbox(uid).map((o) => (o.rev === ops[0].rev ? { ...o, failed: e.code } : o)));
      hooks.onError(e);
      return;
    }
    ops.forEach((o, i) => { if (type === 'upsert') mirror[kind].set(o.id, rows[i]); else mirror[kind].delete(o.id); });
    removeOps(uid, ops);
  }

  // 未送信箱を送る。他の端末のほうが新しかった操作は捨て、捨てたものがあれば true を返す
  async function push(uid, g) {
    let dropped = false;
    const send = async (kind, type) => {
      const mine = outbox(uid).filter((o) => o.kind === kind && o.type === type && !o.failed);
      for (const part of chunks(mine, type === 'upsert' ? WRITE_MAX : ID_MAX)) {
        const newer = new Set();
        for (const ids of chunks(part.map((o) => o.id), ID_MAX)) {
          const byId = new Map(part.map((o) => [o.id, o]));
          for (const r of await run(client.from(kind).select('id,updated_at').in('id', ids), g)) {
            // 見ていた行から変わっていなければ、必ず送る(時計のずれに左右されない)。変わっていたら新しいほうを残す
            const { base, at } = byId.get(r.id);
            const same = base && Date.parse(base) === Date.parse(r.updated_at);
            if (!same && Date.parse(r.updated_at) > at) newer.add(r.id);
          }
        }
        if (newer.size) { dropped = true; removeOps(uid, part.filter((o) => newer.has(o.id))); hooks.onError({ code: 'conflict' }); }
        const ok = part.filter((o) => !newer.has(o.id));
        if (ok.length) await write(uid, kind, type, ok, g);
      }
    };
    // 記録はマシンを参照しているので、追加はマシンから、削除は記録から
    await send('machines', 'upsert');
    await send('sets', 'upsert');
    await send('sets', 'delete');
    await send('machines', 'delete');
    return dropped;
  }

  async function readMenu(g) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const rows = await run(client.from('menus').select('id,date,items,source,created_at')
      .eq('date', today).order('created_at', { ascending: false }).limit(1), g);
    if (rows.length) hooks.onMenu(rows[0]);
  }

  // 同期は同時に1本だけ動かす。動いている間に頼まれた分は、終わってからもう一度行う
  let running = false;
  let again = false;
  let wantPull = false;
  let retryTimer = 0;
  async function sync(opts = {}) {
    if (opts.pull) wantPull = true;
    if (!user) return;
    if (running) { again = true; return; }
    running = true;
    clearTimeout(retryTimer);
    const g = gen;
    const uid = user.id;
    try {
      do {
        again = false;
        const full = wantPull || !mirror;
        await assertSession(uid, g);
        wantPull = false;
        if (full) await pull(uid, g);
        if (await push(uid, g)) { wantPull = again = true; continue; }
        if (hooks.getLocal().owner !== uid && !unsaved.has(uid)) hooks.setOwner(uid);
        emit();
        setStatus({ phase: 'ready', pending: outbox(uid).length > 0 });
        // メニューが読めなくても、記録の同期は成功している
        if (full) await readMenu(g).catch((e) => { if (e !== STALE && !isOffline(e)) hooks.onError(e); });
      } while (again);
    } catch (e) {
      if (e !== STALE) {
        wantPull = true;
        const offline = isOffline(e);
        setStatus({ phase: offline ? 'ready' : 'error', pending: true });
        if (!offline) hooks.onError(e); // 電波が弱いだけなら「同期待ち」の表示で足りる
        retryTimer = setTimeout(sync, RETRY_MS);
      }
    } finally {
      running = false;
    }
    if (g !== gen) sync({ pull: true });
  }

  // 他の端末の変更の知らせ。自分の書き込みの知らせは読み飛ばす
  let remoteTimer = 0;
  function onChange(kind, p) {
    if (mirror && p.eventType === 'DELETE' && p.old && !mirror[kind].has(p.old.id)) return;
    const have = mirror && p.new && mirror[kind].get(p.new.id);
    if (have && Date.parse(have.updated_at) === Date.parse(p.new.updated_at)) return;
    clearTimeout(remoteTimer);
    remoteTimer = setTimeout(() => sync({ pull: true }), 300);
  }

  /* ---------- ログイン ---------- */
  function detach() {
    gen++;
    user = null;
    mirror = null;
    clearTimeout(retryTimer);
    clearTimeout(remoteTimer);
    if (channel) client.removeChannel(channel);
    channel = null;
  }

  // 前に送れなかった行も、開き直したときと電波が戻ったときに、もう一度試す
  function retryFailed(uid) {
    const ops = outbox(uid);
    if (ops.some((o) => o.failed)) writeOutbox(uid, ops.map(({ failed, ...o }) => o));
  }

  function attach(u) {
    detach();
    user = u;
    try { localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ id: u.id, email: u.email || '' })); } catch (e) { hooks.onError(e); }
    retryFailed(u.id);
    const offline = navigator.onLine === false;
    setStatus({ phase: offline ? 'ready' : 'syncing', email: u.email || '', pending: offline || outbox(u.id).length > 0 });
    let first = true;
    channel = client.channel('gymlog');
    for (const kind of Object.keys(KINDS)) {
      channel.on('postgres_changes', { event: '*', schema: 'gym', table: kind }, (p) => onChange(kind, p));
    }
    channel.subscribe((s) => {
      if (s !== 'SUBSCRIBED') return;
      if (!first) sync({ pull: true }); // 切れていた間の変更を読み直す
      first = false;
    });
    sync({ pull: true });
    if (window.GymDrive) window.GymDrive.preload().catch(() => { /* ドライブを使うときに再試行 */ });
  }

  function onSession(event, session) {
    if (session) {
      if (!user || user.id !== session.user.id) attach(session.user);
      return;
    }
    const who = account();
    // 圏外でログインの期限が切れると、ログイン情報は残ったまま null が届く。ログアウトとは区別する
    if (event !== 'SIGNED_OUT' && who && localStorage.getItem(AUTH_KEY)) {
      setStatus({ phase: 'ready', email: who.email, pending: true });
      return;
    }
    detach();
    setStatus({ phase: 'signedout', email: '', pending: false });
  }

  async function wakeUp() {
    if (!client) { boot(); return; }
    if (user) {
      retryFailed(user.id);
      sync({ pull: true });
    } else if (account()) {
      const { data } = await client.auth.getSession();
      if (data.session) onSession('SIGNED_IN', data.session);
    }
  }

  let booting = false;
  async function boot() {
    if (client || booting) return;
    booting = true;
    try {
      const { url, anonKey } = window.GYMLOG_SUPABASE_CONFIG;
      if (!window.supabase) await loadScript(SDK, SDK_HASH);
      client = window.supabase.createClient(url, anonKey, {
        db: { schema: 'gym' },
        auth: { storageKey: AUTH_KEY, persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
      });
      // この中で直接 supabase を呼ぶと固まることがあるので、一度抜けてから処理する
      client.auth.onAuthStateChange((event, session) => { setTimeout(() => onSession(event, session), 0); });
    } catch (e) {
      setStatus({ phase: 'unavailable' });
    } finally {
      booting = false;
    }
  }

  window.GymCloud = {
    async init(h) {
      hooks = h;
      const check = Core.checkConfig(window.GYMLOG_SUPABASE_CONFIG);
      if (check !== 'ok') {
        if (check === 'secret') console.error('supabase-config.js に秘密のキーが入っています。anon(publishable)キーに置き換えてください');
        setStatus({ phase: 'unconfigured' });
        return;
      }
      const who = account();
      if (who) setStatus({ phase: navigator.onLine === false ? 'ready' : 'syncing', email: who.email, pending: true });
      window.addEventListener('online', wakeUp);
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wakeUp(); });
      await boot();
    },

    async signIn({ email, password }) {
      if (!client) return false;
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) hooks.onError(error);
      return !error;
    },

    // この端末だけログアウトする(既定のままだと、同じユーザーを使う他のアプリまでログアウトする)。
    // 未送信の記録は、次に同じ人がログインしたときに送る
    async signOut() {
      localStorage.removeItem(ACCOUNT_KEY);
      detach();
      if (client) {
        await Promise.race([
          client.auth.signOut({ scope: 'local' }).catch(() => {}),
          new Promise((r) => { setTimeout(r, 3000); }), // 圏外で待たされないように
        ]);
      }
      localStorage.removeItem(AUTH_KEY);
      setStatus({ phase: 'signedout', email: '', pending: false });
    },

    get signedIn() { return !!account(); },

    // 手元の記録を、クラウド(または保存済みの未送信箱)に移し終えたか。false の間は、手元の記録を消してはいけない
    get migrated() {
      const who = account();
      return !!who && hooks.getLocal().owner === who.id && !unsaved.has(who.id);
    },

    async saveToDrive(fileName, data) {
      if (!window.GymDrive) throw new Error('unavailable');
      return window.GymDrive.save(fileName, data);
    },

    upsertMachine(m) { change([upsertOp('machines')(m)]); },
    upsertSet(s) { change([upsertOp('sets')(s)]); },
    removeSet(id) { change([deleteOp('sets')(id)]); },
    removeMachineAndSets(id, setIds) { change([deleteOp('machines')(id), ...setIds.map(deleteOp('sets'))]); },
    bulkUpsert(machines, sets) { change([...machines.map(upsertOp('machines')), ...sets.map(upsertOp('sets'))]); },
  };
})();
