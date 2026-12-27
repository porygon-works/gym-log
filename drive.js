// Googleドライブへの JSON 出力。Supabase への移行が終わるまでの、つなぎの機能。
// Firebase は、ドライブ用のアクセストークンを取るためだけに使う(記録は保存しない)。
// 並行運用が終わったら、このファイルと firebase-config.js を削除する。
(() => {
  'use strict';

  const SDK = 'https://www.gstatic.com/firebasejs/10.14.1/';
  // ドライブの連携フォルダ(マイドライブの「Gym-log」)。フォルダを変えるときはここの ID を書き換える
  const DRIVE_FOLDER_ID = '1M_RChx8hv1cUKxYZSsCNEfUbcAHHfPiE';
  const IMPORTED_SUFFIX = '.imported'; // 取り込み済みの印のファイル名: <元のファイル名>.imported

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.crossOrigin = 'anonymous'; // Service Worker でキャッシュできるようにする
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error(`load failed: ${src}`)); };
      document.head.append(s);
    });
  }

  // ボタンを押してから読み込むと、確認画面(ポップアップ)がブロックされやすいので、先に読み込んでおく
  let ready = null;
  function preload() {
    if (!ready) {
      ready = (async () => {
        await loadScript(`${SDK}firebase-app-compat.js`);
        await loadScript(`${SDK}firebase-auth-compat.js`);
        firebase.initializeApp(window.GYMLOG_FIREBASE_CONFIG);
      })();
      ready.catch(() => { ready = null; }); // 次に使うときに、もう一度読み込む
    }
    return ready;
  }

  // ドライブ用のアクセストークン。ボタンを押したときだけ、権限の確認を出して取得する(約1時間有効)。
  // 自分で作ったフォルダに書き込み、Claude が作った印のファイルを読むため、drive.file ではなく drive 権限を使う
  let driveTokenCache = null;
  async function driveToken() {
    if (driveTokenCache && driveTokenCache.exp > Date.now()) return driveTokenCache.token;
    await preload();
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.addScope('https://www.googleapis.com/auth/drive');
    const cred = await firebase.auth().signInWithPopup(provider);
    driveTokenCache = { token: cred.credential.accessToken, exp: Date.now() + 50 * 60 * 1000 };
    return driveTokenCache.token;
  }

  // 1日分の記録を、Googleドライブの連携フォルダ(DRIVE_FOLDER_ID)に JSON で保存する(同名ファイルは上書き)。
  // 保存の前に、取り込み済みの印(<ファイル名>.imported)が付いたファイルを、印ごとゴミ箱に移す。
  // 印は取り込んだ側(Claude など)が作る。Claude のドライブ連携は、自分で作ったファイルしか消せないため。
  async function save(fileName, data) {
    const token = await driveToken();
    const api = 'https://www.googleapis.com/drive/v3/files';
    const call = async (url, init = {}) => {
      const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
      if (r.status === 401) driveTokenCache = null;
      if (!r.ok) {
        const text = await r.text();
        let reason = '';
        try { const j = JSON.parse(text).error; reason = (j.errors && j.errors[0] && j.errors[0].reason) || j.status || ''; } catch (e) { /* 本文が JSON でない */ }
        const err = new Error(`drive ${r.status} ${reason}: ${text.slice(0, 300)}`);
        err.driveStatus = r.status;
        err.driveReason = reason;
        throw err;
      }
      return r.status === 204 ? null : r.json();
    };
    const folderId = DRIVE_FOLDER_ID;
    const list = async (q) => (await call(`${api}?pageSize=1000&fields=files(id,name,modifiedTime,createdTime)&spaces=drive&q=${encodeURIComponent(q)}`)).files;

    // 取り込み済みのファイルを片付ける。印より後に書き換えたファイル(まだ取り込まれていない内容)は残す。
    const files = await list(`'${folderId}' in parents and trashed=false`);
    const byName = new Map(files.map((f) => [f.name, f]));
    const trash = (f) => call(`${api}/${f.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }),
    });
    let cleaned = 0;
    for (const mark of files.filter((f) => f.name.endsWith(IMPORTED_SUFFIX))) {
      const target = byName.get(mark.name.slice(0, -IMPORTED_SUFFIX.length));
      if (target && Date.parse(target.modifiedTime) > Date.parse(mark.createdTime)) continue;
      if (target) { await trash(target); byName.delete(target.name); cleaned++; }
      await trash(mark);
    }

    const existing = byName.get(fileName);
    const boundary = 'gymlog' + Date.now();
    const meta = existing ? {} : { name: fileName, parents: [folderId] };
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
      + `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(data, null, 2)}\r\n--${boundary}--`;
    const up = 'https://www.googleapis.com/upload/drive/v3/files';
    await call(existing ? `${up}/${existing.id}?uploadType=multipart` : `${up}?uploadType=multipart`, {
      method: existing ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    return { updated: !!existing, cleaned };
  }

  window.GymDrive = { preload, save };
})();
