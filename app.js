(() => {
  'use strict';

  const STORE_KEY = 'gymlog.v1';
  const TIMER_KEY = 'gymlog.timerEnd';
  const PRESETS = [60, 90, 120, 180];
  const APP_VERSION = 'v32'; // sw.js の CACHE の番号と揃える
  const VOLUMES = { mid: 0.5, high: 0.85, max: 1 }; // 休憩終了の音量
  const PARTS = ['胸', '背中', '肩', '腕', '脚', '腹', 'その他'];
  const NO_PART = '未分類';

  const $ = (sel, root = document) => root.querySelector(sel);
  const pad = (n) => String(n).padStart(2, '0');
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) {
      if (c == null || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(c));
    }
    return el;
  }

  /* ---------- データ ---------- */
  const defaults = () => ({
    machines: [],
    sets: [],
    lastMachine: null,
    lastPart: 'all', // 記録画面で選んでいる部位 ('all' = すべて)
    lastMode: 'strength', // 記録画面で選んでいる種類 ('strength' = 筋トレ / 'cardio' = 有酸素)
    menu: null, // 今日のメニュー(クラウドの当日分、または貼り付けた内容) { date, items: [{ name, weight, reps, sets, distance, calories }] }
    menuCloudId: null, // 反映済みのクラウドのメニュー(同じものを二度反映しない)
    menuEdit: null, // 手で貼り付けた・消したとき { date, at }。それより古いクラウドのメニューで上書きしない
    owner: null, // クラウドと同期したユーザーID(Supabase)
    // sound: 内蔵の音の名前(beep / chime / bell / arp / siren / coin) または 'custom' = 自分で選んだ音声ファイル(端末内に保存、同期しない)
    settings: { interval: 90, autoStart: true, step: 2.5, volume: 'high', sound: 'beep', soundName: '' },
  });

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY));
      if (s && Array.isArray(s.machines) && Array.isArray(s.sets)) {
        const d = defaults();
        const st = { ...d, ...s, settings: { ...d.settings, ...s.settings } };
        if (st.settings.sound === 'default') st.settings.sound = 'beep'; // 旧バージョンの設定値
        st.machines.forEach((m, i) => {
          if (!Number.isFinite(m.createdAt)) m.createdAt = i;
          m.kind = m.kind === 'cardio' ? 'cardio' : 'strength';
        });
        return st;
      }
    } catch (e) { /* 壊れていたら初期化 */ }
    return defaults();
  }

  let state = load();

  // cloud.js が読み込めなかった場合でも、ローカル保存だけで動くようにする
  const noop = () => {};
  const Cloud = window.GymCloud || {
    init: noop, signIn: noop, signOut: noop, signedIn: false,
    upsertMachine: noop, upsertSet: noop, removeSet: noop, removeMachineAndSets: noop, bulkUpsert: noop,
    saveToDrive: async () => { throw new Error('unavailable'); },
  };

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (e) {
      toast('保存できませんでした(ブラウザの保存領域を確認してください)');
    }
  }

  const machineById = (id) => state.machines.find((m) => m.id === id);
  const isCardio = (m) => !!m && m.kind === 'cardio';
  const isCardioSet = (s) => Number.isFinite(s.distance);
  const strengthMachines = () => state.machines.filter((m) => !isCardio(m));
  const cardioMachines = () => state.machines.filter(isCardio);
  const partOf = (m) => (PARTS.includes(m.part) ? m.part : NO_PART);
  const partsPresent = () => {
    const present = new Set(strengthMachines().map(partOf));
    return [...PARTS, NO_PART].filter((p) => present.has(p));
  };
  const fmtW = (n) => (n === 0 ? '自重' : Number.isInteger(n) ? `${n}kg` : `${+n.toFixed(2)}kg`);
  const fmtDist = (n) => `${+n.toFixed(2)}km`;
  const fmtCal = (n) => `${Math.round(n)}kcal`;
  const fmtSet = (s) => (isCardioSet(s) ? `${fmtDist(s.distance)} / ${fmtCal(s.calories)}` : `${fmtW(s.weight)} × ${s.reps}`);

  // 同じ重量・回数(有酸素なら同じ距離・カロリー)が続いたセットを1行にまとめる。
  // 例: 30kg × 10 を3セット → { sets: [3つ], count: 3 }
  const setKey = (s) => (isCardioSet(s) ? `c|${s.distance}|${s.calories}` : `s|${s.weight}|${s.reps}`);
  function groupSets(sets) {
    const groups = [];
    for (const s of sets) {
      const last = groups[groups.length - 1];
      if (last && last.key === setKey(s)) last.sets.push(s);
      else groups.push({ key: setKey(s), sets: [s] });
    }
    return groups.map((g) => ({ ...g, first: g.sets[0], last: g.sets[g.sets.length - 1], count: g.sets.length }));
  }
  const fmtGroup = (g) => (g.count > 1 ? `${fmtSet(g.first)} ×${g.count}` : fmtSet(g.first));

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function dayLabel(key) {
    const [y, m, d] = key.split('-').map(Number);
    const w = '日月火水木金土'[new Date(y, m - 1, d).getDay()];
    return `${m}/${d}(${w})`;
  }
  const timeLabel = (ts) => { const d = new Date(ts); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

  /* ---------- トースト ---------- */
  let toastTimer = 0;
  function toast(msg, ms = 2200) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  /* ---------- タブ ---------- */
  function showTab(name) {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
    if (name === 'history') renderHistory();
    if (name === 'admin') renderAdmin();
    if (name === 'record' || name === 'menu') renderRecord();
    $('main').scrollTo(0, 0);
  }
  document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => showTab(t.dataset.tab)));
  document.querySelectorAll('[data-goto]').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.goto)));

  /* ---------- 記録 ---------- */
  let selId = null;

  function latestSet(mid) {
    let best = null;
    for (const s of state.sets) if (s.machineId === mid && (!best || s.ts > best.ts)) best = s;
    return best;
  }

  function lastSession(mid) {
    const today = dayKey(Date.now());
    const prev = state.sets.filter((s) => s.machineId === mid && dayKey(s.ts) !== today);
    if (!prev.length) return null;
    const key = dayKey(Math.max(...prev.map((s) => s.ts)));
    return { key, sets: prev.filter((s) => dayKey(s.ts) === key).sort((a, b) => a.ts - b.ts) };
  }

  // 入力欄の初期値は、そのマシンの直近の記録にする(なければ標準値)
  function prefillInputs(id) {
    const last = latestSet(id);
    if (isCardio(machineById(id))) {
      $('#distance').value = last && isCardioSet(last) ? last.distance : 3;
      $('#calories').value = last && isCardioSet(last) ? last.calories : 200;
    } else {
      $('#weight').value = last && !isCardioSet(last) ? last.weight : 20;
      $('#reps').value = last && !isCardioSet(last) ? last.reps : 10;
    }
  }

  function selectMachine(id) {
    selId = id;
    state.lastMachine = id;
    save();
    prefillInputs(id);
    renderRecord();
  }

  function setMode(mode) {
    state.lastMode = mode;
    save();
    renderRecord();
  }

  function renderRecord() {
    renderMenu();
    const has = state.machines.length > 0;
    $('#record-empty').hidden = has;
    $('#record-body').hidden = !has;
    if (!has) return;

    // 筋トレ / 有酸素 の切り替え
    const mode = state.lastMode === 'cardio' ? 'cardio' : 'strength';
    const cardio = mode === 'cardio';
    $('#mode-chips').replaceChildren(...[['strength', '筋トレ'], ['cardio', '有酸素']].map(([key, label]) =>
      h('button', {
        class: 'chip', type: 'button', role: 'radio',
        'aria-checked': String(key === mode),
        onclick: () => setMode(key),
      }, label)));

    const pool = cardio ? cardioMachines() : strengthMachines();
    $('#mode-empty').hidden = pool.length > 0;
    $('#mode-body').hidden = pool.length === 0;
    if (!pool.length) {
      $('#mode-empty-text').textContent = cardio
        ? '有酸素のマシンがまだありません。「管理」で、種類を「有酸素」にして登録してください。'
        : '筋トレのマシンがまだありません。';
      return;
    }

    // 筋トレは部位で絞り込む。選んだ部位にマシンがなければ「すべて」に戻す
    const parts = cardio ? [] : partsPresent();
    let partSel = state.lastPart;
    if (partSel !== 'all' && !parts.includes(partSel)) partSel = 'all';
    const visible = partSel === 'all' ? pool : pool.filter((m) => partOf(m) === partSel);

    if (!visible.some((m) => m.id === selId)) {
      const next = visible.find((m) => m.id === state.lastMachine) || visible[0];
      selId = next.id;
      prefillInputs(next.id);
    }

    $('#part-wrap').hidden = cardio || parts.length < 2;
    $('#part-chips').replaceChildren(...['all', ...parts].map((p) =>
      h('button', {
        class: 'chip', type: 'button', role: 'radio',
        'aria-checked': String(p === partSel),
        onclick: () => { state.lastPart = p; save(); renderRecord(); },
      }, p === 'all' ? 'すべて' : p)));

    $('#strength-inputs').hidden = cardio;
    $('#cardio-inputs').hidden = !cardio;

    const chips = $('#machine-chips');
    chips.replaceChildren(...visible.map((m) =>
      h('button', {
        class: 'chip', type: 'button', role: 'radio',
        'aria-checked': String(m.id === selId),
        onclick: () => selectMachine(m.id),
      }, m.name)));

    const ls = lastSession(selId);
    const lastBox = $('#last-session');
    lastBox.replaceChildren(
      ls
        ? h('div', {}, '前回 ', h('strong', {}, dayLabel(ls.key)), h('div', { class: 'sets' }, groupSets(ls.sets).map(fmtGroup).join(' / ')))
        : h('div', {}, 'このマシンの前回の記録はまだありません'));

    const today = dayKey(Date.now());
    const todays = state.sets.filter((s) => s.machineId === selId && dayKey(s.ts) === today).sort((a, b) => a.ts - b.ts);
    const box = $('#today-sets');
    if (!todays.length) {
      box.replaceChildren(h('div', { class: 'none' }, '今日はまだ記録がありません'));
    } else {
      box.replaceChildren(...todays.map((s, i) => h('div', { class: 'row' },
        h('span', { class: 'num' }, String(i + 1)),
        h('span', { class: 'grow val' }, fmtSet(s)),
        h('span', { class: 'time' }, timeLabel(s.ts)),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'この記録を削除', onclick: () => deleteSet(s.id) }, '✕'))));
    }
  }

  function deleteSet(id, count = 1) {
    const msg = count > 1 ? `この記録(${count}セット)から、最後の1セットを削除しますか?` : 'この記録を削除しますか?';
    if (!confirm(msg)) return;
    state.sets = state.sets.filter((s) => s.id !== id);
    save();
    Cloud.removeSet(id);
    renderRecord();
    renderHistory();
  }

  // ＋/− ボタン: 入力欄ごとの刻みと下限
  const stepConfig = {
    weight: () => ({ step: Number(state.settings.step) || 2.5, min: 0 }),
    reps: () => ({ step: 1, min: 1 }),
    distance: () => ({ step: 0.1, min: 0 }),
    calories: () => ({ step: 10, min: 0 }),
  };
  document.querySelectorAll('.step').forEach((b) => b.addEventListener('click', () => {
    const input = $(`#${b.dataset.target}`);
    const { step, min } = stepConfig[b.dataset.target]();
    const cur = parseFloat(input.value);
    const next = Math.max(min, Math.round(((Number.isNaN(cur) ? 0 : cur) + Number(b.dataset.dir) * step) * 100) / 100);
    input.value = next;
  }));

  $('#add-set').addEventListener('click', () => {
    const weight = parseFloat($('#weight').value);
    const reps = parseInt($('#reps').value, 10);
    if (!machineById(selId)) return toast('マシンを選んでください');
    if (!(weight >= 0) || !(reps > 0)) return toast('重量と回数を入力してください');
    const set = { id: uid(), machineId: selId, weight, reps, ts: Date.now() };
    state.sets.push(set);
    save();
    Cloud.upsertSet(set);
    renderRecord();
    if (state.settings.autoStart) startTimer();
    toast(`記録しました: ${fmtW(weight)} × ${reps}`);
  });

  // 有酸素は距離とカロリーだけ。休憩のインターバルは動かさない
  $('#add-cardio').addEventListener('click', () => {
    const distance = Math.round(parseFloat($('#distance').value) * 100) / 100;
    const calories = Math.round(parseFloat($('#calories').value));
    if (!isCardio(machineById(selId))) return toast('マシンを選んでください');
    if (!(distance >= 0) || !(calories >= 0) || (distance === 0 && calories === 0)) return toast('距離かカロリーを入力してください');
    const set = { id: uid(), machineId: selId, distance, calories, ts: Date.now() };
    state.sets.push(set);
    save();
    Cloud.upsertSet(set);
    renderRecord();
    toast(`記録しました: ${fmtSet(set)}`);
  });

  /* ---------- 履歴 ---------- */
  // 履歴は From〜To の範囲だけ表示する(初期値は今日〜今日)。「検索」を押したときに範囲を変える
  const historyRange = { from: dayKey(Date.now()), to: dayKey(Date.now()) };
  $('#history-from').value = historyRange.from;
  $('#history-to').value = historyRange.to;
  $('#history-search').addEventListener('submit', (e) => {
    e.preventDefault();
    let from = $('#history-from').value || dayKey(Date.now());
    let to = $('#history-to').value || from;
    if (from > to) [from, to] = [to, from];
    $('#history-from').value = historyRange.from = from;
    $('#history-to').value = historyRange.to = to;
    renderHistory();
  });

  function renderHistory() {
    const root = $('#history-list');
    if (!state.sets.length) {
      root.replaceChildren(h('div', { class: 'empty' }, 'まだ記録がありません'));
      return;
    }
    const { from, to } = historyRange;
    const inRange = state.sets.filter((s) => { const k = dayKey(s.ts); return k >= from && k <= to; });
    if (!inRange.length) {
      root.replaceChildren(h('div', { class: 'empty' }, from === to ? `${dayLabel(from)} の記録はありません` : 'この期間の記録はありません'));
      return;
    }
    const days = new Map();
    for (const s of inRange.sort((a, b) => a.ts - b.ts)) {
      const k = dayKey(s.ts);
      if (!days.has(k)) days.set(k, new Map());
      const byMachine = days.get(k);
      if (!byMachine.has(s.machineId)) byMachine.set(s.machineId, []);
      byMachine.get(s.machineId).push(s);
    }
    const out = [];
    for (const k of [...days.keys()].sort().reverse()) {
      const dayEl = h('div', { class: 'day' }, h('div', { class: 'day-head' },
        h('h3', {}, dayLabel(k)),
        h('button', { class: 'btn small', type: 'button', onclick: (e) => saveDayToDrive(k, e.currentTarget) }, 'ドライブへ')));
      for (const [mid, sets] of days.get(k)) {
        // 同じ重量・回数のセットは1行にまとめ、「3セット」のように回数を示す
        const rows = groupSets(sets).map((g) => h('div', { class: 'row' },
          h('span', { class: 'grow val' }, fmtSet(g.first)),
          g.count > 1 || !isCardioSet(g.first) ? h('span', { class: 'pill' }, `${g.count}セット`) : null,
          h('span', { class: 'time' }, timeLabel(g.last.ts)),
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'この記録を編集', onclick: () => editGroup(g) }, '✎'),
          h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'この記録を削除', onclick: () => deleteSet(g.last.id, g.count) }, '✕')));
        dayEl.append(h('div', { class: 'card' },
          h('div', { class: 'mname' }, machineById(mid)?.name ?? '(削除済みのマシン)'),
          ...rows));
      }
      out.push(dayEl);
    }
    root.replaceChildren(...out);
  }

  /* ---------- 今日のメニュー ---------- */
  const normName = (n) => String(n).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  function machineByName(name) {
    const k = normName(name);
    return state.machines.find((m) => normName(m.name) === k)
      || state.machines.find((m) => normName(m.name).includes(k) || k.includes(normName(m.name))) || null;
  }

  // Claude が出す形式を読み取る。1行に1種目:
  //   パワーレッグプレス 80kg×15 ×3     (重量×回数 ×セット数)
  //   ランニングマシン 1km / 100kcal      (有酸素)
  function parseMenu(text) {
    const X = '[×xX*✕＊]';
    const strengthRe = new RegExp(`^(.+?)\\s*[:：]?\\s+(自重|\\d+(?:\\.\\d+)?\\s*(?:kg|KG|Kg|㎏)?)\\s*${X}\\s*(\\d+)\\s*回?(?:\\s*${X}\\s*(\\d+)\\s*(?:セット|sets?)?)?\\s*$`);
    const cardioRe = /^(.+?)\s*[:：]?\s+(\d+(?:\.\d+)?)\s*km(?:\s*[/／,、]?\s*(\d+(?:\.\d+)?)\s*kcal)?\s*$/i;
    let date = dayKey(Date.now());
    const items = [];
    let skipped = 0;
    for (let raw of String(text).split(/\r?\n/)) {
      let line = raw.normalize('NFKC').trim().replace(/^[-・*•\d.)）]+\s+/, '').trim();
      if (!line || line.startsWith('```') || /^gymlog-menu/i.test(line)) continue;
      const dm = line.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
      if (dm) { date = `${dm[1]}-${pad(+dm[2])}-${pad(+dm[3])}`; continue; }
      let m = line.match(cardioRe);
      if (m) {
        const it = { name: m[1].trim(), distance: parseFloat(m[2]) };
        if (m[3] != null) it.calories = parseFloat(m[3]);
        items.push(it);
        continue;
      }
      m = line.match(strengthRe);
      if (m) {
        const w = m[2].startsWith('自重') ? 0 : parseFloat(m[2]);
        items.push({ name: m[1].trim(), weight: w, reps: parseInt(m[3], 10), sets: m[4] ? parseInt(m[4], 10) : 1 });
        continue;
      }
      skipped++;
    }
    return { menu: { date, items: items.slice(0, 40) }, skipped };
  }

  const isCardioItem = (it) => Number.isFinite(it.distance);
  function fmtTarget(it) {
    if (isCardioItem(it)) return `${fmtDist(it.distance)}${Number.isFinite(it.calories) ? ` / ${fmtCal(it.calories)}` : ''}`;
    return `${fmtW(it.weight)} × ${it.reps}回 × ${it.sets}セット`;
  }

  function pickMenuItem(it, m) {
    state.lastMode = isCardioItem(it) ? 'cardio' : 'strength';
    state.lastPart = 'all';
    selectMachine(m.id);
    if (isCardioItem(it)) {
      $('#distance').value = it.distance;
      if (Number.isFinite(it.calories)) $('#calories').value = it.calories;
    } else {
      $('#weight').value = it.weight;
      $('#reps').value = it.reps;
    }
    showTab('record');
    toast(`${m.name}: ${fmtTarget(it)}`);
  }

  function renderMenu() {
    const box = $('#menu-card');
    const menu = state.menu;
    const openBtn = h('button', { class: 'btn', type: 'button', onclick: openMenuDialog }, menu ? '貼り付け直す' : '貼り付け');
    if (!menu || !menu.items.length) {
      box.replaceChildren(h('div', { class: 'menu-head' }, h('h2', {}, '今日のメニュー'), openBtn),
        h('p', { class: 'muted', style: 'margin:0' }, 'ログインしていると、今日のメニューが自動で表示されます。Claudeが出したメニューを貼り付けることもできます'));
      return;
    }
    const today = dayKey(Date.now());
    const clearBtn = h('button', { class: 'btn', type: 'button', onclick: () => {
      if (!confirm('今日のメニューを消しますか?')) return;
      state.menuEdit = { date: menu.date, at: Date.now() };
      state.menu = null; save(); renderMenu();
    } }, '消す');
    const rows = menu.items.map((it) => {
      const m = machineByName(it.name);
      const done = m ? state.sets.filter((s) => s.machineId === m.id && dayKey(s.ts) === today).length : 0;
      const need = isCardioItem(it) ? 1 : it.sets;
      const finished = !!m && done >= need;
      return h('button', {
        class: `menu-item${finished ? ' done' : ''}${m ? '' : ' unknown'}${m && m.id === selId ? ' current' : ''}`, type: 'button',
        onclick: () => (m ? pickMenuItem(it, m) : toast(`「${it.name}」はマシン未登録です(管理タブで登録してください)`)),
      },
      h('div', { class: 'mi-main' },
        h('div', { class: 'mi-name' }, it.name),
        h('div', { class: 'mi-target' }, m ? fmtTarget(it) : `${fmtTarget(it)}(未登録)`)),
      h('span', { class: 'mi-prog' }, finished ? '✓' : `${Math.min(done, need)}/${need}`));
    });
    box.replaceChildren(...[
      h('div', { class: 'menu-head' }, h('h2', {}, `今日のメニュー(${dayLabel(menu.date)})`), h('div', { style: 'display:flex;gap:6px' }, openBtn, clearBtn)),
      menu.date !== today ? h('p', { class: 'menu-old' }, '日付が今日ではありません。新しいメニューを貼り付けてください') : null,
      h('div', { class: 'menu-list' }, rows),
    ].filter(Boolean));
  }

  function openMenuDialog() {
    $('#menu-text').value = '';
    $('#menu-dialog').showModal();
  }
  $('#menu-cancel').addEventListener('click', () => $('#menu-dialog').close());
  $('#menu-paste').addEventListener('click', async () => {
    try { $('#menu-text').value = await navigator.clipboard.readText(); } catch (e) { toast('貼り付けできませんでした。入力欄を長押しして貼り付けてください'); }
  });
  $('#menu-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const { menu, skipped } = parseMenu($('#menu-text').value);
    if (!menu.items.length) return toast('メニューを読み取れませんでした。形式を確認してください');
    state.menu = menu;
    state.menuEdit = { date: menu.date, at: Date.now() };
    save();
    $('#menu-dialog').close();
    renderRecord();
    toast(`${menu.items.length}種目を取り込みました${skipped ? `(読めない行が${skipped}行ありました)` : ''}`);
  });

  /* ---------- 記録の編集(同じ内容のまとまり全体の重量・回数などを直す) ---------- */
  let editing = null;
  function editGroup(g) {
    const cardio = isCardioSet(g.first);
    editing = { g, cardio };
    $('#edit-title').textContent = `${machineById(g.first.machineId)?.name ?? '(削除済みのマシン)'}の記録を編集`;
    $('#edit-note').textContent = g.count > 1 ? `この${g.count}セットすべてに反映されます` : '';
    $('#edit-l1').textContent = cardio ? '距離 (km)' : '重量 (kg)';
    $('#edit-l2').textContent = cardio ? 'カロリー (kcal)' : '回数';
    $('#edit-v1').value = cardio ? g.first.distance : g.first.weight;
    $('#edit-v2').value = cardio ? g.first.calories : g.first.reps;
    $('#edit-dialog').showModal();
  }
  $('#edit-cancel').addEventListener('click', () => $('#edit-dialog').close());
  $('#edit-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!editing) return;
    const { g, cardio } = editing;
    const v1 = Math.round(parseFloat($('#edit-v1').value) * 100) / 100;
    const v2 = cardio ? Math.round(parseFloat($('#edit-v2').value)) : parseInt($('#edit-v2').value, 10);
    const ok = cardio ? (v1 >= 0 && v2 >= 0 && !(v1 === 0 && v2 === 0)) : (v1 >= 0 && v2 > 0);
    if (!ok) return toast(cardio ? '距離かカロリーを入力してください' : '重量と回数を入力してください');
    for (const s of g.sets) {
      if (cardio) { s.distance = v1; s.calories = v2; } else { s.weight = v1; s.reps = v2; }
      Cloud.upsertSet(s);
    }
    save();
    $('#edit-dialog').close();
    editing = null;
    renderRecord();
    renderHistory();
    toast(`書き換えました: ${fmtSet(g.sets[0])}${g.count > 1 ? ` (${g.count}セット)` : ''}`);
  });

  /* ---------- Googleドライブへの出力(日記用) ---------- */
  function buildDayJson(key) {
    const byMachine = new Map();
    for (const s of state.sets.filter((x) => dayKey(x.ts) === key).sort((a, b) => a.ts - b.ts)) {
      if (!byMachine.has(s.machineId)) byMachine.set(s.machineId, []);
      byMachine.get(s.machineId).push(s);
    }
    return {
      date: key,
      exportedAt: new Date().toISOString(),
      workouts: [...byMachine].map(([mid, sets]) => {
        const m = machineById(mid);
        const cardio = isCardio(m) || isCardioSet(sets[0]);
        return {
          machine: m?.name ?? '(削除済み)',
          type: cardio ? 'cardio' : 'strength',
          ...(m && m.part && !cardio ? { part: m.part } : {}),
          summary: groupSets(sets).map(fmtGroup).join(', '),
          sets: sets.map((s) => (cardio
            ? { time: timeLabel(s.ts), distanceKm: s.distance, calories: s.calories }
            : { time: timeLabel(s.ts), weightKg: s.weight, reps: s.reps })),
        };
      }),
    };
  }

  async function saveDayToDrive(key, btn) {
    if (!Cloud.signedIn) return toast('管理タブでログインしてください');
    btn.disabled = true;
    try {
      const r = await Cloud.saveToDrive(`gymlog-${key}.json`, buildDayJson(key));
      toast(`${r.updated ? 'ドライブのファイルを更新しました' : 'ドライブに保存しました(Gym-log フォルダ)'}${r.cleaned ? `。取り込み済みの${r.cleaned}件を片付けました` : ''}`);
    } catch (e) {
      console.warn(e);
      const msg = String(e && (e.code || e.message));
      if (/popup|cancel/.test(msg)) toast('ドライブへの保存を中止しました');
      else if (e.driveReason === 'accessNotConfigured' || e.driveReason === 'SERVICE_DISABLED') toast('Google Drive API が有効になっていません(Google Cloud で有効化してください)', 6000);
      else if (e.driveStatus === 404) toast('ドライブの Gym-log フォルダが見つかりません(消したか、IDが変わった可能性があります)', 6000);
      else if (e.driveReason === 'insufficientPermissions' || e.driveReason === 'PERMISSION_DENIED') toast('ドライブへのアクセス許可がありません。もう一度押して、ドライブの項目にチェックを入れてください', 6000);
      else toast(`ドライブに保存できませんでした: ${msg.slice(0, 120)}`, 6000);
    } finally {
      btn.disabled = false;
    }
  }

  /* ---------- 管理 ---------- */
  function renderAdmin() {
    const list = $('#machine-list');
    if (!state.machines.length) {
      list.replaceChildren(h('div', { class: 'none' }, 'マシンを追加してください'));
    } else {
      const rows = [];
      const strength = strengthMachines();
      for (const part of [...PARTS, NO_PART]) {
        const ms = strength.filter((m) => partOf(m) === part);
        if (!ms.length) continue;
        rows.push(h('div', { class: 'group-head' }, `筋トレ・${part}(${ms.length})`));
        for (const m of ms) {
          rows.push(h('div', { class: 'row' },
            h('span', { class: 'grow' }, m.name),
            h('select', {
              class: 'part-select', 'aria-label': `${m.name}の部位`,
              onchange: (e) => changePart(m.id, e.target.value),
            }, partOptions(partOf(m) === NO_PART ? '' : m.part)),
            h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${m.name}の名前を変更`, onclick: () => renameMachine(m.id) }, '✎'),
            h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${m.name}を削除`, onclick: () => deleteMachine(m.id) }, '✕')));
        }
      }
      const cardio = cardioMachines();
      if (cardio.length) {
        rows.push(h('div', { class: 'group-head' }, `有酸素(${cardio.length})`));
        for (const m of cardio) {
          rows.push(h('div', { class: 'row' },
            h('span', { class: 'grow' }, m.name),
            h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${m.name}の名前を変更`, onclick: () => renameMachine(m.id) }, '✎'),
            h('button', { class: 'icon-btn', type: 'button', 'aria-label': `${m.name}を削除`, onclick: () => deleteMachine(m.id) }, '✕')));
        }
      }
      list.replaceChildren(...rows);
    }
    $('#opt-auto').checked = !!state.settings.autoStart;
    $('#opt-step').value = String(state.settings.step);
    $('#opt-volume').value = state.settings.volume in VOLUMES ? state.settings.volume : 'high';
    renderSoundName();
    renderCloud();
    renderDiag();
  }

  // iPhone のホーム画面アプリでは、window の高さが実画面より上端の安全領域の分(約59pt)低く報告され、
  // アプリの描画範囲の下に、アプリの外の余白ができる(伸ばしても切り取られるため、アプリ側では埋められない)。
  // その外側にホームバーが入るので、タブバー内の下の安全余白(env(safe-area-inset-bottom))は重複して不要になる。
  // 差(gap)が上の安全領域と一致するときだけ、この不具合とみなす(ステータスバーが画面に重ならない設定のときの差は不具合ではない)。
  let noBottomInset = false;
  function measureInsetTop() {
    const probe = h('div', { style: 'position:fixed;visibility:hidden;left:0;top:0;padding-top:env(safe-area-inset-top)' });
    document.body.append(probe);
    const v = parseFloat(getComputedStyle(probe).paddingTop) || 0;
    probe.remove();
    return v;
  }
  function fitFooter() {
    const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    const gap = standalone && innerHeight > innerWidth ? Math.max(screen.width, screen.height) - innerHeight : 0;
    noBottomInset = gap > 0 && gap <= 100 && Math.abs(gap - measureInsetTop()) <= 2;
    document.documentElement.style.setProperty('--safe-bottom', noBottomInset ? '0px' : 'env(safe-area-inset-bottom)');
  }
  fitFooter();
  ['resize', 'orientationchange', 'pageshow'].forEach((ev) => window.addEventListener(ev, fitFooter));

  // 表示のずれを調べるための情報。画面のスクリーンショットを送ってもらう用
  function renderDiag() {
    const probe = h('div', { style: 'position:fixed;visibility:hidden;left:0;top:0;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom) 0' });
    document.body.append(probe);
    const cs = getComputedStyle(probe);
    const inset = `上 ${cs.paddingTop} / 下 ${cs.paddingBottom}`;
    probe.remove();
    const px = (n) => Math.round(n * 10) / 10;
    const rect = (sel) => { const r = $(sel).getBoundingClientRect(); return `上${px(r.top)} 下${px(r.bottom)}`; };
    const vv = window.visualViewport;
    const lines = [
      `版: ${APP_VERSION}`,
      `ホーム画面起動: ${navigator.standalone === true || matchMedia('(display-mode: standalone)').matches ? 'はい' : 'いいえ'}`,
      `window: ${innerWidth} x ${innerHeight}`,
      `visualViewport: ${vv ? `${px(vv.width)} x ${px(vv.height)} (上${px(vv.offsetTop)})` : '-'}`,
      `screen: ${screen.width} x ${screen.height}`,
      `安全領域: ${inset}`,
      `下の安全余白を外す: ${noBottomInset ? 'はい' : 'いいえ'}`,
      `body: ${rect('body')}`,
      `main: ${rect('main')}`,
      `タイマー: ${rect('#timer')}`,
      `タブ: ${rect('.tabs')}`,
      `音の状態: ${T.ctx ? T.ctx.state : 'なし'}`,
      '--- タイマーの記録(新しい順) ---',
      ...(() => { try { return JSON.parse(localStorage.getItem('gymlog.timerlog') || '[]').reverse(); } catch (e) { return []; } })(),
    ];
    $('#diag').textContent = lines.join('\n');
  }
  window.addEventListener('resize', () => { if ($('#view-admin').classList.contains('active')) renderDiag(); });

  const partOptions = (selected) => [
    h('option', { value: '', selected: !selected }, NO_PART),
    ...PARTS.map((p) => h('option', { value: p, selected: p === selected }, p)),
  ];

  function changePart(id, part) {
    const m = machineById(id);
    if (!m) return;
    m.part = part;
    save();
    Cloud.upsertMachine(m);
    renderAdmin();
  }

  // 登録フォームの種類・部位は、続けて登録しやすいよう前回の選択を覚えておく
  $('#machine-part').replaceChildren(...partOptions(''));
  // 有酸素には部位がないので、種類が有酸素のときは部位の選択を隠す
  $('#machine-kind').addEventListener('change', () => {
    $('#machine-part').hidden = $('#machine-kind').value === 'cardio';
  });

  $('#machine-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('#machine-name');
    const name = input.value.trim();
    if (!name) return;
    if (state.machines.some((m) => m.name === name)) return toast('同じ名前のマシンがあります');
    const kind = $('#machine-kind').value === 'cardio' ? 'cardio' : 'strength';
    const machine = { id: uid(), name, createdAt: Date.now(), kind, part: kind === 'cardio' ? '' : $('#machine-part').value };
    state.machines.push(machine);
    save();
    Cloud.upsertMachine(machine);
    input.value = '';
    renderAdmin();
    toast(`追加しました: ${name}`);
  });

  function renameMachine(id) {
    const m = machineById(id);
    const name = (prompt('新しい名前', m.name) || '').trim();
    if (!name || name === m.name) return;
    if (state.machines.some((x) => x.id !== id && x.name === name)) return toast('同じ名前のマシンがあります');
    m.name = name;
    save();
    Cloud.upsertMachine(m);
    renderAdmin();
  }

  function deleteMachine(id) {
    const m = machineById(id);
    const n = state.sets.filter((s) => s.machineId === id).length;
    if (!confirm(`「${m.name}」を削除しますか?${n ? `\nこのマシンの記録 ${n} セットも削除されます。` : ''}`)) return;
    const setIds = state.sets.filter((s) => s.machineId === id).map((s) => s.id);
    state.machines = state.machines.filter((x) => x.id !== id);
    state.sets = state.sets.filter((s) => s.machineId !== id);
    if (selId === id) selId = null;
    save();
    Cloud.removeMachineAndSets(id, setIds);
    renderAdmin();
  }

  $('#opt-auto').addEventListener('change', (e) => { state.settings.autoStart = e.target.checked; save(); });
  $('#opt-step').addEventListener('change', (e) => { state.settings.step = Number(e.target.value); save(); });
  $('#opt-volume').addEventListener('change', (e) => { state.settings.volume = e.target.value; save(); });
  $('#test-sound').addEventListener('click', () => { ensureAudio(); rebuildAudioIfStuck(); beep(); });

  // 音を選んだら、すぐに鳴らして確かめられるようにする
  $('#sound-kind').addEventListener('change', (e) => {
    state.settings.sound = e.target.value;
    save();
    ensureAudio();
    rebuildAudioIfStuck();
    beep();
  });

  $('#sound-pick').addEventListener('click', () => $('#sound-file').click());
  $('#sound-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) return toast('ファイルが大きすぎます(10MBまで)');
    try {
      const data = await file.arrayBuffer();
      const buffer = await decodeAudio(data); // 先に再生できるか確かめる
      await idb.set('custom', { name: file.name, data });
      customBuffer = buffer;
      state.settings.sound = 'custom';
      state.settings.soundName = file.name;
      save();
      renderSoundName();
      toast('休憩終了の音を設定しました');
      beep();
    } catch (err) {
      toast('この音声ファイルは使えません(wav / mp3 / m4a を選んでください)');
    }
  });
  $('#sound-reset').addEventListener('click', async () => {
    try { await idb.del('custom'); } catch (e) { /* 無視 */ }
    customBuffer = null;
    state.settings.sound = 'beep';
    state.settings.soundName = '';
    save();
    renderSoundName();
    toast('保存した音声を削除しました');
  });

  /* ---------- バックアップ / Claudeへの共有 ---------- */
  function buildSummaryText() {
    const lines = ['# Gym Log 記録'];
    const days = new Map();
    for (const s of [...state.sets].sort((a, b) => a.ts - b.ts)) {
      const k = dayKey(s.ts);
      if (!days.has(k)) days.set(k, new Map());
      const bm = days.get(k);
      if (!bm.has(s.machineId)) bm.set(s.machineId, []);
      bm.get(s.machineId).push(s);
    }
    for (const k of [...days.keys()].sort().reverse()) {
      lines.push('', `## ${k}`);
      for (const [mid, sets] of days.get(k)) {
        const m = machineById(mid);
        const label = `${m?.name ?? '(削除済み)'}${isCardio(m) ? '(有酸素)' : ''}`;
        lines.push(`- ${label}: ${groupSets(sets).map(fmtGroup).join(', ')}`);
      }
    }
    return lines.join('\n');
  }

  $('#copy-btn').addEventListener('click', async () => {
    if (!state.sets.length) return toast('記録がまだありません');
    const text = buildSummaryText();
    try {
      await navigator.clipboard.writeText(text);
      toast('コピーしました。Claudeに貼り付けてください');
    } catch (e) {
      prompt('コピーして使ってください', text);
    }
  });

  $('#export-btn').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: `gymlog-${dayKey(Date.now())}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('#import-btn').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const machines = (data.machines || []).filter((m) => m && typeof m.id === 'string' && typeof m.name === 'string');
      const sets = (data.sets || []).filter((s) => s && typeof s.machineId === 'string' && Number.isFinite(s.ts)
        && ((Number.isFinite(s.weight) && Number.isFinite(s.reps)) || (Number.isFinite(s.distance) && Number.isFinite(s.calories))));
      if (!machines.length && !sets.length) throw new Error('empty');
      const merge = Cloud.signedIn; // クラウド同期中は、他の端末の記録を消さないよう「追加」にする
      const msg = merge
        ? `マシン ${machines.length} 件、記録 ${sets.length} セットを追加します。\n同じIDの記録は上書きされます。よろしいですか?`
        : `マシン ${machines.length} 件、記録 ${sets.length} セットを読み込みます。\n今のデータは置き換えられます。よろしいですか?`;
      if (!confirm(msg)) return;
      const nm = machines.map((m, i) => ({
        id: m.id, name: m.name, createdAt: Number.isFinite(m.createdAt) ? m.createdAt : i, part: PARTS.includes(m.part) ? m.part : '',
        kind: m.kind === 'cardio' ? 'cardio' : 'strength',
      }));
      const ns = sets.map((s) => {
        const base = { id: typeof s.id === 'string' ? s.id : uid(), machineId: s.machineId, ts: s.ts };
        return Number.isFinite(s.distance) && Number.isFinite(s.calories)
          ? { ...base, distance: s.distance, calories: s.calories }
          : { ...base, weight: s.weight, reps: s.reps };
      });
      if (merge) {
        const byId = (list, add) => [...new Map([...list, ...add].map((x) => [x.id, x])).values()];
        state.machines = byId(state.machines, nm).sort((a, b) => a.createdAt - b.createdAt);
        state.sets = byId(state.sets, ns);
        Cloud.bulkUpsert(nm, ns);
      } else {
        const d = defaults();
        state = {
          ...d,
          machines: nm,
          sets: ns,
          lastMachine: data.lastMachine ?? null,
          settings: { ...d.settings, ...(data.settings || {}) },
        };
      }
      selId = null;
      save();
      renderAdmin();
      renderRecord();
      toast('読み込みました');
    } catch (err) {
      toast('読み込めませんでした。ファイルを確認してください');
    }
  });

  /* ---------- タイマー ---------- */
  const T = { endAt: 0, doneAt: 0, tickId: 0, ctx: null, wake: null, sched: null };
  const LOG_KEY = 'gymlog.timerlog';
  // 通知が鳴らなかった原因を後から調べるための記録(直近30件、この端末の中だけ)
  function tlog(ev) {
    try {
      const log = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
      const d = new Date();
      log.push(`${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${ev} [音:${T.ctx ? T.ctx.state : 'なし'} 画面:${document.visibilityState}]`);
      localStorage.setItem(LOG_KEY, JSON.stringify(log.slice(-30)));
    } catch (e) { /* 無視 */ }
  }
  try { T.endAt = Number(localStorage.getItem(TIMER_KEY)) || 0; } catch (e) { /* 無視 */ }

  const fmtTime = (sec) => `${Math.floor(sec / 60)}:${pad(sec % 60)}`;
  function persistTimer() {
    try { localStorage.setItem(TIMER_KEY, String(T.endAt)); } catch (e) { /* 無視 */ }
  }

  // 音の出力(AudioContext)を、鳴らせる状態にしておく。
  // iPhone では、別アプリの音声・電話・画面ロックなどで 'suspended' や 'interrupted' になり、
  // 画面をタップするまで鳴らなくなる。そのため、タップのたびに状態を確かめて復帰させる。
  function ensureAudio() {
    // 通知音のような短い音として扱う(iOS 16.4 以降)。'playback' だと裏の YouTube などを止めてしまう
    try { if (navigator.audioSession) navigator.audioSession.type = 'transient'; } catch (e) { /* 非対応は無視 */ }
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!T.ctx || T.ctx.state === 'closed') T.ctx = new AC();
      if (T.ctx.state !== 'running') T.ctx.resume().catch(() => { /* 次のタップで再試行 */ });
    } catch (e) { /* 音なしで続行 */ }
  }
  ['pointerdown', 'touchstart', 'keydown'].forEach((ev) => document.addEventListener(ev, ensureAudio, { passive: true }));

  // 復帰できなかった出力は作り直す(タップの直後に呼ぶ)
  function rebuildAudioIfStuck() {
    setTimeout(() => {
      if (T.ctx && T.ctx.state !== 'running') {
        try { T.ctx.close(); } catch (e) { /* 無視 */ }
        T.ctx = null;
        ensureAudio();
      }
    }, 300);
  }

  /* 自分の音声ファイル: この端末の IndexedDB にだけ保存する(サーバーや公開サイトには置かない) */
  const idb = {
    open() {
      return new Promise((resolve, reject) => {
        const r = indexedDB.open('gymlog-sound', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('kv');
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
    },
    async get(key) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const q = db.transaction('kv').objectStore('kv').get(key);
        q.onsuccess = () => resolve(q.result);
        q.onerror = () => reject(q.error);
      });
    },
    async set(key, value) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const t = db.transaction('kv', 'readwrite');
        t.objectStore('kv').put(value, key);
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      });
    },
    async del(key) {
      const db = await this.open();
      return new Promise((resolve, reject) => {
        const t = db.transaction('kv', 'readwrite');
        t.objectStore('kv').delete(key);
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
      });
    },
  };
  let customBuffer = null; // デコード済みの音声(AudioBuffer)

  function decodeAudio(arrayBuffer) {
    ensureAudio();
    if (!T.ctx) return Promise.reject(new Error('no audio'));
    // Safari はコールバック形式のほうが確実。元のデータは壊れないよう複製して渡す
    return new Promise((resolve, reject) => T.ctx.decodeAudioData(arrayBuffer.slice(0), resolve, reject));
  }

  // 音の選択欄を、いまの設定に合わせて作り直す。「自分の音声」は、保存してあるときだけ出す
  function renderSoundName() {
    const sel = $('#sound-kind');
    const hasCustom = !!state.settings.soundName && !!customBuffer;
    sel.replaceChildren(
      ...Object.entries(SOUNDS).map(([key, s]) => h('option', { value: key }, s.label)),
      hasCustom ? h('option', { value: 'custom' }, `自分の音声: ${state.settings.soundName}`) : null);
    sel.value = state.settings.sound in SOUNDS || hasCustom ? state.settings.sound : 'beep';
  }

  async function loadCustomSound() {
    try {
      if (state.settings.soundName) {
        const rec = await idb.get('custom');
        customBuffer = rec ? await decodeAudio(rec.data) : null;
        if (!rec) {
          state.settings.soundName = '';
          if (state.settings.sound === 'custom') state.settings.sound = 'beep';
          save();
        }
      }
    } catch (e) {
      customBuffer = null; // 読めなければ標準の音で鳴らす
    }
    renderSoundName();
  }

  /* 内蔵の音(アプリ内で合成するオリジナルの音)。それぞれ (ctx, out, t0) で、t0 秒後から out へ鳴らす */
  const tone = (ctx, out, { f, t, d, type = 'sine', g = 1, a = 0.01 }) => {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = type;
    osc.frequency.value = f;
    env.gain.setValueAtTime(0.0001, t);
    env.gain.exponentialRampToValueAtTime(g, t + a);
    env.gain.exponentialRampToValueAtTime(0.0001, t + d);
    osc.connect(env).connect(out);
    osc.start(t);
    osc.stop(t + d + 0.02);
  };

  const SOUNDS = {
    // 高めの矩形波の「ピピピピッ」。いちばん目立つ
    beep: {
      label: 'ピピピピッ(標準)',
      play: (ctx, out, t0) => [0, 0.25, 0.5, 0.75, 1.3, 1.55, 1.8, 2.05].forEach((off, i) =>
        tone(ctx, out, { f: i % 4 === 3 ? 2093 : 1568, t: t0 + off, d: 0.19, type: 'square' })),
    },
    // ドアチャイムの「ピンポーン」
    chime: {
      label: 'ピンポーン',
      play: (ctx, out, t0) => {
        [[1319, 0, 0.7], [1047, 0.5, 1.4], [1319, 1.9, 0.7], [1047, 2.4, 1.4]].forEach(([f, off, d]) => {
          tone(ctx, out, { f, t: t0 + off, d, g: 1 });
          tone(ctx, out, { f: f * 2, t: t0 + off, d: d * 0.6, g: 0.35 });
        });
      },
    },
    // 金属的なベルの「カーン」。倍音を重ねる
    bell: {
      label: 'ベル(カーン)',
      play: (ctx, out, t0) => [0, 1.1, 2.2].forEach((off) =>
        [[1, 1], [2.76, 0.6], [5.4, 0.35], [8.93, 0.2]].forEach(([mul, g]) =>
          tone(ctx, out, { f: 880 * mul, t: t0 + off, d: 1.6 / Math.sqrt(mul), g, a: 0.003 }))),
    },
    // ドミソド〜と駆け上がるアルペジオ
    arp: {
      label: 'ファンファーレ',
      play: (ctx, out, t0) => {
        [523, 659, 784, 1047, 1319].forEach((f, i) => tone(ctx, out, { f, t: t0 + i * 0.12, d: i === 4 ? 1.2 : 0.3, type: 'triangle' }));
        [523, 659, 784, 1047, 1319].forEach((f, i) => tone(ctx, out, { f, t: t0 + 1.8 + i * 0.12, d: i === 4 ? 1.2 : 0.3, type: 'triangle' }));
      },
    },
    // 2つの音を交互に鳴らす警報
    siren: {
      label: 'サイレン',
      play: (ctx, out, t0) => [0, 0.35, 0.7, 1.05, 1.4, 1.75, 2.1, 2.45].forEach((off, i) =>
        tone(ctx, out, { f: i % 2 ? 660 : 880, t: t0 + off, d: 0.33, type: 'sawtooth', g: 0.7 })),
    },
    // コインを取ったような「ピロリン」
    coin: {
      label: 'ピロリン',
      play: (ctx, out, t0) => [0, 0.9, 1.8].forEach((off) => {
        tone(ctx, out, { f: 988, t: t0 + off, d: 0.1, type: 'square' });
        tone(ctx, out, { f: 1319, t: t0 + off + 0.1, d: 0.6, type: 'square' });
      }),
    },
  };

  // 休憩終了の音。選んだ音(内蔵 or 自分の音声ファイル)を鳴らす。
  // コンプレッサーで音割れを抑えつつ音量を稼ぐ
  // Bluetooth イヤホンは無音が続くと省電力になり、短い音の頭が欠ける。
  // 終了の少し前に、聞こえないほど小さい音を出して接続を起こしておく
  function wakeAudioOutput() {
    ensureAudio();
    const ctx = T.ctx;
    if (!ctx || ctx.state !== 'running') return;
    const g = ctx.createGain();
    g.gain.value = 0.0005;
    const o = ctx.createOscillator();
    o.frequency.value = 440;
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 1.2);
  }

  // 終了の音を when 秒後(音声時計の上)に鳴らす。止められるように、専用の音量ノードを返す。
  // 先に予約しておけば、画面が暗くなって JS のタイマーが遅れても、音声側が時刻どおりに鳴らす
  function playEnd(when) {
    const ctx = T.ctx;
    if (!ctx) return null;
    const vol = VOLUMES[state.settings.volume] ?? VOLUMES.high;
    const master = ctx.createGain();
    master.gain.value = vol;
    const comp = ctx.createDynamicsCompressor();
    master.connect(comp).connect(ctx.destination);
    const t0 = ctx.currentTime + when;
    if (state.settings.sound === 'custom' && customBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = customBuffer;
      master.gain.value = vol * 2; // 録音された音は小さめのことが多いので持ち上げる
      src.connect(master);
      src.start(t0);
    } else {
      (SOUNDS[state.settings.sound] || SOUNDS.beep).play(ctx, master, t0);
    }
    return { master, comp, at: t0 };
  }

  function cancelSched() {
    if (!T.sched) return;
    try { T.sched.node.master.disconnect(); T.sched.node.comp.disconnect(); T.sched.ping.disconnect(); } catch (e) { /* 無視 */ }
    T.sched = null;
  }

  // タイマー開始(や延長)のたびに、終了の音を予約し直す
  function scheduleEnd() {
    cancelSched();
    const ctx = T.ctx;
    if (!ctx || ctx.state !== 'running' || !T.endAt) return;
    const left = (T.endAt - Date.now()) / 1000;
    if (left <= 0) return;
    const ping = ctx.createGain(); // Bluetooth イヤホンを起こす、聞こえないほど小さい音
    ping.gain.value = 0.0005;
    const o = ctx.createOscillator();
    o.frequency.value = 440;
    o.connect(ping).connect(ctx.destination);
    o.start(ctx.currentTime + Math.max(0, left - 1.5));
    o.stop(ctx.currentTime + left + 0.5);
    const node = playEnd(left);
    T.sched = { node, ping, endAt: T.endAt };
    tlog(`予約 ${Math.round(left)}秒後`);
  }

  function beep() {
    if (navigator.vibrate) navigator.vibrate([250, 120, 250, 120, 500]);
    // 予約した音が、すでに鳴っている(音声時計が終了時刻に届いた)なら、重ねて鳴らさない
    const s = T.sched;
    if (s && T.ctx && T.ctx.state === 'running' && T.ctx.currentTime >= s.node.at - 0.5) {
      tlog('終了(予約の音が鳴った)');
      T.sched = null;
      return;
    }
    cancelSched();
    ensureAudio();
    if (!T.ctx) { tlog('終了(音の出力なし)'); return; }
    tlog(`終了(その場で再生 / 予約=${s ? '音が止まっていた' : 'なし'})`);
    playEnd(0.35);
  }

  async function requestWake() {
    try {
      if (navigator.wakeLock && !T.wake) {
        T.wake = await navigator.wakeLock.request('screen');
        T.wake.addEventListener('release', () => { T.wake = null; });
      }
    } catch (e) { /* 非対応・拒否は無視 */ }
  }
  function releaseWake() {
    try { if (T.wake) T.wake.release(); } catch (e) { /* 無視 */ }
    T.wake = null;
  }

  // タイマー開始のタップで鳴らす、短いクリック音。
  // iPhone で別アプリの音楽が流れているとき、タップ中に一度も音を出さないと、
  // 音の出力が有効にならず、休憩終了の音(タップから離れた時刻に鳴る)が無音になることがある。
  // タップの中で実際に音を出して、出力を有効にしておく役目もある
  function playClick() {
    const ctx = T.ctx;
    if (!ctx) return;
    const vol = VOLUMES[state.settings.volume] ?? VOLUMES.high;
    const out = ctx.createGain();
    out.gain.value = vol * 0.6;
    out.connect(ctx.destination);
    tone(ctx, out, { f: 1800, t: ctx.currentTime + 0.01, d: 0.05, a: 0.003 });
  }

  function startTimer(secs = state.settings.interval) {
    ensureAudio();
    playClick();
    rebuildAudioIfStuck();
    T.endAt = Date.now() + secs * 1000;
    T.doneAt = 0;
    persistTimer();
    scheduleEnd();
    setTimeout(() => { if (T.endAt && !T.sched) scheduleEnd(); }, 400); // 音の準備が間に合わなかったとき
    requestWake();
    ensureTick();
    tick();
  }

  function stopTimer() {
    cancelSched();
    T.endAt = 0;
    T.doneAt = 0;
    persistTimer();
    releaseWake();
    clearInterval(T.tickId);
    T.tickId = 0;
    tick();
  }

  function ensureTick() {
    if (!T.tickId) T.tickId = setInterval(tick, 250);
  }

  function tick() {
    const el = $('#timer');
    let left = 0;
    if (T.endAt) {
      left = Math.ceil((T.endAt - Date.now()) / 1000);
      if (left <= 2 && left > 0 && !T.sched && T.pingedFor !== T.endAt) {
        T.pingedFor = T.endAt;
        wakeAudioOutput();
      }
      if (left <= 0) {
        T.endAt = 0;
        T.doneAt = Date.now();
        persistTimer();
        releaseWake();
        beep();
      }
    }
    const running = T.endAt > 0;
    const done = !running && T.doneAt && Date.now() - T.doneAt < 6000;
    if (!running && !done) {
      clearInterval(T.tickId);
      T.tickId = 0;
      T.doneAt = 0;
    } else {
      ensureTick();
    }
    el.classList.toggle('running', running);
    el.classList.toggle('done', !!done);
    el.classList.toggle('idle', !running && !done);
    $('#timer-time').textContent = running ? fmtTime(left) : done ? 'GO!' : fmtTime(state.settings.interval);
    $('#timer-label').textContent = running ? '休憩中' : done ? '休憩おわり' : 'インターバル';
    $('#timer-toggle').textContent = running ? 'リセット' : 'スタート';
    $('#timer-add').hidden = !running;
  }

  function renderPresets() {
    $('#presets').replaceChildren(...PRESETS.map((sec) => h('button', {
      class: 'preset', type: 'button', role: 'radio',
      'aria-checked': String(sec === state.settings.interval),
      onclick: () => {
        state.settings.interval = sec;
        save();
        renderPresets();
        if (T.endAt) startTimer(sec); else tick();
      },
    }, sec >= 60 && sec % 60 === 0 ? `${sec / 60}分` : `${sec}秒`)));
  }

  $('#timer-toggle').addEventListener('click', () => (T.endAt ? stopTimer() : startTimer()));
  $('#timer-add').addEventListener('click', () => {
    if (!T.endAt) return;
    T.endAt += 30000;
    persistTimer();
    scheduleEnd();
    tick();
  });

  document.addEventListener('visibilitychange', () => {
    tlog(document.visibilityState === 'visible' ? '画面に戻った' : '画面が隠れた');
    if (document.visibilityState === 'visible') {
      ensureAudio();
      if (T.endAt) {
        if (!T.sched) setTimeout(scheduleEnd, 400); // 止まっていた音を復帰できたら、予約し直す
        requestWake();
        tick();
      }
    }
  });

  /* ---------- クラウド同期 ---------- */
  let cloudStatus = { phase: 'loading', email: '', pending: false };
  let lastErrorAt = 0;
  let deniedShown = false;

  function renderCloud() {
    const box = $('#cloud-card');
    const { phase, email, pending } = cloudStatus;
    const note = (t) => h('p', { class: 'muted' }, t);
    let body;
    if (phase === 'loading') {
      body = [note('クラウド機能を準備しています…')];
    } else if (phase === 'unavailable') {
      body = [note('クラウドに接続できません。電波のある場所で開き直すと使えるようになります。それまでは、この端末だけに記録されます。')];
    } else if (phase === 'unconfigured') {
      body = [note('クラウドの接続先が設定されていません(supabase-config.js にキーを入れてください)。それまでは、この端末だけに記録されます。')];
    } else if (phase === 'signedout') {
      body = [
        note('家計簿と同じメールとパスワードでログインすると、記録がクラウドに保存され、ほかの端末と共有できます。この端末にある今の記録は、初回ログイン時にクラウドへ移されます。'),
        h('form', { id: 'login-form', class: 'login-form', onsubmit: doSignIn },
          h('div', { class: 'field' }, h('label', { for: 'login-email' }, 'メール'),
            h('input', { id: 'login-email', type: 'email', autocomplete: 'username', required: true })),
          h('div', { class: 'field' }, h('label', { for: 'login-password' }, 'パスワード'),
            h('input', { id: 'login-password', type: 'password', autocomplete: 'current-password', required: true })),
          h('button', { class: 'btn primary', type: 'submit' }, 'ログイン')),
      ];
    } else {
      const label = phase === 'error' ? '同期に失敗しました' : phase === 'syncing' ? '同期しています…' : pending ? '同期待ち(オフライン、または送信中)' : '同期済み';
      body = [
        h('div', { class: 'cloud-user' }, h('strong', {}, email || 'ログイン中'), h('span', { class: `sync-state${pending || phase !== 'ready' ? ' wait' : ''}` }, label)),
        h('button', { class: 'btn', type: 'button', onclick: doSignOut }, 'ログアウト'),
      ];
    }
    box.replaceChildren(...body);
  }

  async function doSignIn(e) {
    e.preventDefault();
    const btn = $('#login-form button');
    btn.disabled = true;
    try {
      await Cloud.signIn({ email: $('#login-email').value.trim(), password: $('#login-password').value });
    } finally {
      btn.disabled = false;
    }
  }

  async function doSignOut() {
    // クラウドに移し終える前なら、この端末の記録が唯一のものかもしれないので、消さない
    const keep = !Cloud.migrated;
    if (!confirm(keep
      ? 'ログアウトします。\nクラウドに移し終えていない記録があるため、この端末の記録は消さずに残します。\nよろしいですか?'
      : 'ログアウトします。\nこの端末の記録は消去されます(クラウドには残り、次回ログインで戻ります。未送信の記録は、この端末で次にログインしたときに送られます)。\nよろしいですか?')) return;
    await Cloud.signOut();
    if (keep) return;
    state = defaults();
    selId = null;
    save();
    renderRecord();
    renderHistory();
    renderAdmin();
  }

  function errorMessage(e) {
    const code = (e && e.code) || '';
    const msg = (e && e.message) || '';
    if (code === 'conflict') return '同じ記録がほかの端末で直されていたため、新しいほうを残しました';
    if (/quota/i.test(`${e && e.name} ${msg}`)) return '端末の保存領域がいっぱいです。同期が終わるまでアプリを閉じないでください';
    if (code === 'invalid_credentials') return 'メールかパスワードが違います';
    if (code === 'email_not_confirmed') return 'このユーザーはまだ確認されていません(Supabaseで確認済みにしてください)';
    if (code === '42501' && !/row-level security/.test(msg)) return '同期が許可されていません(gymスキーマの権限を確認してください)';
    if (code === 'PGRST106') return 'gymスキーマが公開されていません(Exposed schemasを確認してください)';
    if (/^2[23]/.test(code) || code === '42501') return `クラウドに保存できない記録があります(${code})。この端末には残っています`;
    if (/api key/i.test(msg)) return 'キーが違います(supabase-config.js を確認してください)';
    if (/fetch|network|load failed/i.test(msg)) return '通信できませんでした';
    return `同期エラー: ${code || (e && e.message) || '不明'}`;
  }

  const cloudHooks = {
    getLocal: () => state,
    dropLocal: () => { state = defaults(); selId = null; },
    setOwner: (uid) => { state.owner = uid; save(); },
    onStatus: (s) => { cloudStatus = s; renderCloud(); },
    onError: (e) => {
      console.error(e);
      // 「許可されていません」は、起動中に何度出ても同じ内容なので、1回だけ知らせる
      if (e && e.code === '42501') {
        if (deniedShown) return;
        deniedShown = true;
      }
      if (Date.now() - lastErrorAt < 3000) return;
      lastErrorAt = Date.now();
      toast(errorMessage(e));
    },
    onMenu: (row) => {
      if (!window.GymCloudCore.shouldApplyMenu(row, state)) return;
      const menu = window.GymCloudCore.menuFromRow(row);
      if (!menu) return;
      state.menu = menu;
      state.menuCloudId = row.id;
      save();
      renderMenu();
      toast(`今日のメニュー(${menu.items.length}種目)が届きました`);
    },
    onRemote: (kind, items) => {
      if (kind === 'machines') {
        state.machines = items.filter((m) => m.name).sort((a, b) => a.createdAt - b.createdAt);
      } else {
        state.sets = items.filter((s) => s.machineId && Number.isFinite(s.ts)
          && ((Number.isFinite(s.weight) && s.reps > 0) || (Number.isFinite(s.distance) && Number.isFinite(s.calories))));
      }
      save();
      renderRecord();
      if ($('#view-history').classList.contains('active')) renderHistory();
      if ($('#view-admin').classList.contains('active')) renderAdmin();
    },
  };

  /* ---------- 起動 ---------- */
  renderCloud();
  Cloud.init(cloudHooks);
  renderPresets();
  if (T.endAt && T.endAt <= Date.now()) { T.endAt = 0; persistTimer(); }
  if (T.endAt) { requestWake(); ensureTick(); }
  tick();
  renderRecord();
  loadCustomSound();

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => { /* 非対応環境では無視 */ });
    });
  }
})();
