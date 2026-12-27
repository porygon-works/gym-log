// クラウド同期のうち、通信も画面も使わない部分。Node のテストからも読み込む。
(() => {
  'use strict';

  const iso = (at) => new Date(at).toISOString();
  const isCardioSet = (s) => Number.isFinite(s.distance);

  const machineRow = (m, userId, at) => ({
    id: m.id, user_id: userId, name: m.name, part: m.part || '', kind: m.kind === 'cardio' ? 'cardio' : 'strength',
    created_at: Math.trunc(Number(m.createdAt)) || 0, updated_at: iso(at),
  });
  // 筋トレと有酸素のどちらか一方だけが入る。まとめて送るときに列がそろうよう、使わない列は null にする
  const setRow = (s, userId, at) => {
    const cardio = isCardioSet(s);
    return {
      id: s.id, user_id: userId, machine_id: s.machineId,
      weight: cardio ? null : s.weight, reps: cardio ? null : s.reps,
      distance: cardio ? s.distance : null, calories: cardio ? s.calories : null,
      ts: Math.trunc(s.ts), updated_at: iso(at),
    };
  };
  const rowToMachine = (r) => ({
    id: r.id, name: r.name, part: r.part || '', kind: r.kind === 'cardio' ? 'cardio' : 'strength', createdAt: Number(r.created_at) || 0,
  });
  const rowToSet = (r) => {
    const base = { id: r.id, machineId: r.machine_id, ts: Number(r.ts) };
    return r.distance != null
      ? { ...base, distance: Number(r.distance), calories: Number(r.calories) }
      : { ...base, weight: Number(r.weight), reps: Number(r.reps) };
  };

  // マシンが削除済みの記録を保存するための、代わりのマシン
  const lostMachine = (s) => ({
    id: s.machineId, name: `削除済み ${s.machineId}`.slice(0, 40), createdAt: 0, part: '', kind: isCardioSet(s) ? 'cardio' : 'strength',
  });

  // サーバーの写しに、まだ送っていない操作を重ねる
  function applyOutbox(kind, items, ops) {
    const map = new Map(items.map((x) => [x.id, x]));
    for (const op of ops) {
      if (op.kind !== kind) continue;
      if (op.type === 'delete') map.delete(op.id);
      else map.set(op.id, op.item);
    }
    return [...map.values()];
  }

  function checkConfig(cfg) {
    const key = cfg && cfg.anonKey;
    if (!cfg || !cfg.url || !key || /^YOUR_/.test(key)) return 'unconfigured';
    if (/^sb_secret_/.test(key)) return 'secret';
    try {
      const role = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role;
      if (role && role !== 'anon') return 'secret';
    } catch (e) { /* JWT でないキー(sb_publishable_) */ }
    return 'ok';
  }

  // その行だけが悪い(送り直しても通らない)エラーか。通信・ログイン・表の権限の問題は含めない
  function isRowError(e) {
    const code = String((e && e.code) || '');
    return /^2[23]/.test(code) || (code === '42501' && /row-level security/.test(e.message || ''));
  }

  const toNum = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN);
  // gym.menus の行を state.menu の形にする。読めない種目は飛ばす
  function menuFromRow(row) {
    if (!row || !Array.isArray(row.items)) return null;
    const items = [];
    for (const it of row.items) {
      const name = it && typeof it.name === 'string' ? it.name.trim() : '';
      if (!name) continue;
      const distance = toNum(it.distance);
      const calories = toNum(it.calories);
      const weight = toNum(it.weight);
      const reps = toNum(it.reps);
      const sets = toNum(it.sets);
      if (distance >= 0) items.push({ name, distance, ...(calories >= 0 ? { calories } : {}) });
      else if (weight >= 0 && reps > 0) items.push({ name, weight, reps, sets: sets > 0 ? sets : 1 });
    }
    return items.length ? { date: row.date, items: items.slice(0, 40) } : null;
  }

  // 同じ行を二度反映しない。その日のメニューを手で貼り付けた・消したあとは、それより新しい行だけを反映する
  function shouldApplyMenu(row, { menuCloudId, menuEdit } = {}) {
    if (row.id === menuCloudId) return false;
    return !(menuEdit && menuEdit.date === row.date && menuEdit.at >= Date.parse(row.created_at));
  }

  const core = { machineRow, setRow, rowToMachine, rowToSet, lostMachine, applyOutbox, checkConfig, isRowError, menuFromRow, shouldApplyMenu };
  if (typeof module !== 'undefined' && module.exports) module.exports = core;
  else window.GymCloudCore = core;
})();
