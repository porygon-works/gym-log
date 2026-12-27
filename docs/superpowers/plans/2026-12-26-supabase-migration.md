# gym-log Supabase移行 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 保存層を Firebase から Supabase(gymスキーマ)に替え、当日メニューを自動で表示し、既存記録を照合つきで移せるようにする。

**Architecture:** 端末の変更は、まず localStorage の未送信箱(outbox)に入れ、1本ずつ直列に送る。画面に出す記録は「サーバーの写し＋未送信分」。Realtime は「変わった」という合図にだけ使い、合図・復帰・画面表示のたびに読み直す。

**Tech Stack:** 素の HTML/JS(ビルドなし)、supabase-js 2.121.0(jsDelivr、SRI付き)、テストは node:test + jsdom + PGlite(開発時のみ)

**Spec:** `docs/superpowers/specs/2026-12-26-supabase-migration-design.md`

## Global Constraints

- service_role キー、DBパスワードをコードや Git に入れない。anon キーは `YOUR_SUPABASE_ANON_KEY` のまま置く
- URL は `https://ipwrkyjmvrmhwhurhuly.supabase.co`、スキーマは `gym`
- Cloud の init/signIn/signOut/upsertMachine/upsertSet/removeSet/removeMachineAndSets/bulkUpsert/signedIn/saveToDrive を維持し、app.js の変更は最小にする
- ドライブ出力とメニューの貼り付けは残す
- ブランチは feature/supabase-backend。main へマージしない。本番DBは変更しない

## 設計上の決定

| 論点 | 決定 | 理由 |
|---|---|---|
| ログアウト | `scope: 'local'` | 既定の global は、同じユーザーの家計簿まで全端末でログアウトさせる |
| 認証の保存キー | `gymlog.auth` | 同じドメインの他アプリと混ざらない |
| オフライン中の期限切れ | 最後の利用者を `gymlog.account` に覚え、session が null でも未送信箱に積む | null をログアウト扱いにすると、圏外の記録が復帰時に消える |
| 競合 | 操作時刻を updated_at に書き、サーバーのほうが新しければ端末の操作を捨てる | 設計書の「同期の競合判定用」 |
| 送れない行 | 1件ずつ送り直し、不正な行だけ残して知らせる。残りは送る | 1件の不正で全体を止めない。記録も捨てない |
| 旧 owner(Firebase UID) | UUID でない owner は本人の旧データとして取り込む | 別人扱いにすると、手元の記録が消える |
| 当日メニュー | 適用済みIDと手動編集の時刻を覚え、新しい行だけ反映 | 貼り付けや「消す」を次の起動で上書きしない |
| ドライブ | drive.js に分離し、Firebase Auth はトークン取得だけに使う | 移行後に丸ごと消せる |
| Realtime | `0002_gym_realtime.sql` で publication に追加(適用は Muse) | 未登録だと変更通知が届かない |

## Review Focus

1. 圏外で起動し、トークンも期限切れ: 記録でき、復帰後に送られる → Task 2
2. 記録が1000件を超える: 全件読む(切れた結果で手元を消さない) → Task 2
3. 送信中・読み込み中に追加した記録: 画面からもサーバーからも消えない → Task 2
4. Firebase 版から更新した端末の初回ログイン: 手元の記録が消えず、クラウドに移る → Task 2
5. 手動で貼ったメニューが、再起動で古いクラウド版に戻らない → Task 3

---

### Task 1: スキーマ検証と Realtime

**Files:** Create `supabase/migrations/0002_gym_realtime.sql`, `tests/schema.test.mjs`

- [ ] PGlite に auth スキーマの代用品を作り、0001→0002 を2回ずつ流す。テスト: 他人の行が select/update/delete/insert で触れない、anon は読めない、筋トレと有酸素の混在・範囲外は拒否、publication に machines と sets がある
- [ ] 0002 がなく失敗することを確認 → 0002 を書く(登録済みなら何もしない) → 通す → commit

### Task 2: 同期層

**Files:** Create `cloud-core.js`, `supabase-config.js`, `drive.js`, `tests/cloud-core.test.mjs`, `tests/cloud.test.mjs`, `tests/helpers/fake-supabase.mjs`; Modify `cloud.js`

**Interfaces — Produces:**
- `window.GymCloudCore`(Node では module.exports): `machineRow(m, userId, at)`, `setRow(s, userId, at)`, `rowToMachine(r)`, `rowToSet(r)`, `applyOutbox(kind, items, ops)`, `checkConfig(cfg) → 'ok'|'unconfigured'|'secret'`, `isRowError(e)`, `menuFromRow(row) → {date, items}|null`, `shouldApplyMenu(row, {menuCloudId, menuEdit})`
- op: `{kind, id, type:'upsert'|'delete', item, at, rev, failed?}`
- `Cloud.signIn({email, password}) → Promise<boolean>`、hooks に `onMenu(row)` を追加、phase に `unconfigured` を追加
- `window.GymDrive`: `preload()`, `save(fileName, data)`

- [ ] 純粋関数のテスト → 失敗 → 実装 → 通す
- [ ] 本物の supabase-js を、メモリ上の PostgREST/Auth の代用品につないで同期をテストする: 記録→保存→再読み込み、オフライン→復帰、Review Focus 1〜4、別端末との競合、不正な行、FK順、別アカウント、local スコープのログアウト、Realtime 合図 → 失敗 → 実装 → 通す → commit

### Task 3: アプリ画面・メニュー・Service Worker

**Files:** Modify `app.js`, `index.html`, `sw.js`, `style.css`; Create `tests/app.test.mjs`

- [ ] jsdom でテスト: ログインフォームが signIn を呼ぶ、当日メニューの表示、手動の貼り付けと「消す」が残る、記録→履歴→編集→削除、タイマーの開始とリセット、APP_VERSION と CACHE が v32 で一致、ASSETS のファイルがすべて存在する、SDK がキャッシュ対象
- [ ] 失敗 → 実装 → 通す → commit

### Task 4: 既存記録の移行スクリプト

**Files:** Create `scripts/migrate-export.mjs`, `tests/migrate.test.mjs`

**Interfaces — Produces:** `prepare(json) → {machines, sets, errors, orphans}`, `totals(sets) → {count, volume}`(volume は 0.01kg 単位の整数で合計), `run({file, url, key, email, password, dryRun, fetch, log}) → boolean`

- [ ] テスト: 件数と総負荷量が一致すれば true、2回流しても増えず既存行を上書きしない、不正な行があれば何も送らない、削除済みマシンの記録は代わりのマシンを作って残す、不一致なら false、dryRun は書かない
- [ ] 失敗 → 実装 → 通す → commit

### Task 5: README、実ブラウザ確認、レビュー

**Files:** Modify `README.md`

- [ ] キーの設定、0002 の適用、移行手順、テスト方法を書く
- [ ] 全テスト + Chromium で通し確認 + 秘密情報の検査 → レビュー → 指摘を直す → commit
