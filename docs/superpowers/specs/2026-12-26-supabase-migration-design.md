# gym-log Supabase移行 設計書

作成：2026-12-26（Muse）／実装：Claude Code／検収：Muse

## 目的

- 記録とメニューの受け渡し手作業（Drive JSON、メニュー貼り付け）をなくす
- バックエンドを家計簿・pe-shoplogと同じSupabaseプロジェクト（porygon-works）に一本化する
- Museが記録を直接読み、メニューを直接書けるようにする

## 範囲

- 対象：gym-logの保存層（Firebase Auth + Firestore → Supabase Auth + Postgres）、メニュー取得、既存記録の移行
- 範囲外：UIの作り直し（現行PWAの画面・タイマー・音はそのまま）、グラフ機能（別途）、Notion日記生成（Muse側で対応）
- DriveへのJSON出力とメニュー貼り付けは、移行完了まで残し、完了後に削除する

## データモデル（gymスキーマ）

既存アプリの慣習に合わせ、専用スキーマ `gym` を作る。

### gym.machines

| 列 | 型 | 備考 |
|---|---|---|
| id | text PK | 既存IDをそのまま使う（移行を単純にする） |
| user_id | uuid | auth.users参照、RLS用 |
| name | text | 1〜40文字 |
| part | text | 胸/背中/肩/腕/脚/腹/その他/空 |
| kind | text | strength / cardio |
| created_at | bigint | 既存createdAt（並び順用） |
| updated_at | timestamptz | 同期の競合判定用 |

### gym.sets

| 列 | 型 | 備考 |
|---|---|---|
| id | text PK | 既存ID |
| user_id | uuid | RLS用 |
| machine_id | text | gym.machines参照 |
| weight | numeric null | 筋トレ時 |
| reps | int null | 筋トレ時 |
| distance | numeric null | 有酸素時（km） |
| calories | numeric null | 有酸素時（kcal） |
| ts | bigint | 記録時刻（epoch ms、既存形式） |
| updated_at | timestamptz | |

制約：筋トレ（weight, reps）と有酸素（distance, calories）のどちらか一方だけが入る。値の範囲は現行firestore.rulesと同じ。

### gym.menus

| 列 | 型 | 備考 |
|---|---|---|
| id | uuid PK | |
| user_id | uuid | RLS用 |
| date | date | メニューの日付 |
| items | jsonb | [{name, weight, reps, sets} または {name, distance, calories}]（現行menu.items形式） |
| source | text | Muse / claude / manual |
| created_at | timestamptz | |

同じ日付に複数あれば最新を採用する。

### gym.proposals_log（将来用、今回作るだけ）

提案と実績の差を残す。列：id, user_id, date, menu_id, diff jsonb, created_at。書き込みはMuse側。

## 認証とRLS

- Supabase Authを使う。既存アプリと同じユーザー（メール＋パスワード）を流用する
- 全テーブルRLS有効。本人の行だけ読み書き可（user_id = auth.uid()）
- anonキー＋RLSで守る。service_roleキーはアプリに入れない
- `gym` スキーマをData APIのExposed schemasに追加する（MuseがManagement APIで実施）

## アプリ側の変更

- cloud.jsをSupabase版に差し替える。app.jsのCloudインターフェース（init/signIn/signOut/upsertMachine/upsertSet/removeSet/removeMachineAndSets/bulkUpsert）は維持し、app.jsの変更を最小にする
- Supabase JSクライアントはCDNから読み込む（現行Firebase SDKと同じ方式）。ビルドなしを維持
- リアルタイム購読で他端末の変更を反映する。オフライン時はlocalStorageに保存し、復帰時に未送信分をupsertする（現行のpending表示を維持）
- メニュー：起動時とログイン時に当日のgym.menus最新行を取得し、state.menuへ反映する。貼り付けUIは残す（手動上書き用）
- ログインUI：メール＋パスワード。既存のGoogleログインUIは置き換える
- APP_VERSIONとsw.jsのCACHE番号を上げる

## Muse側の連携

- MuseはSupabase Management APIでスキーマ作成・RLS・Exposed schemas設定を行う
- メニュー提案はgym.menusへINSERTする。記録の読み取りはSQLで行う
- 日記生成は記録をSQLで集計し、Notion日記・筋トレ記録DBへ書く（Drive JSON廃止）

## 移行手順

1. Museがgymスキーマとテーブル、RLSを作成する
2. Claude Codeがアプリを実装し、テストを通す
3. 既存記録の移行：アプリのエクスポートJSON（全記録）を移行スクリプトで投入する。投入前後で件数と総負荷量（weight×reps合計）を照合し、一致を確認する
4. 本人がスマホでログインし、記録・メニュー表示・タイマーを確認する
5. 1週間並行運用（Firestoreは読むだけ残す）。問題なければDrive出力・Firebase関連コードを削除するPRを別途作る

## ロールバック

- 移行中はFirestoreのデータを消さない。問題があれば旧版（main）に戻すだけで復旧できる
- Supabase側のgymスキーマは独立しているので、落としても他アプリに影響しない

## 受け入れ条件

- [ ] ログインして既存のマシンと記録がすべて表示される（件数照合済み）
- [ ] 新しいセットを記録するとSupabaseに保存され、再読み込みしても残る
- [ ] オフラインで記録し、オンライン復帰後に同期される
- [ ] gym.menusに当日メニューを入れると、アプリ起動時に表示される
- [ ] 他ユーザーの行が見えない（RLS確認）
- [ ] タイマー・音・履歴・管理タブが従来どおり動く

## 実装への指示

- superpowersの手順（計画→TDD→レビュー）で進める
- 秘密情報（service_roleキー、DBパスワード）をコードやGitに入れない。anonキーとプロジェクトURLは公開前提でconfigファイルに置いてよい
- 変更はfeature/supabase-backendブランチ。mainへのマージは本人の確認後
