# chobod（IncomeExpenseTrackingApp）システム仕様書

## 1. 概要・目的
本システムは、日常のレシート・支出・収入・賞味期限・常備品ストック・買い物リスト・口座/カード引落・立替精算を一元管理するための Web アプリケーション（PWA対応）である。
- **ログイン画面**: アカウント認証に加え、**新規アカウント作成**を行える（作成後はそのままログイン状態へ移行）。
- **設定画面**: ユーザー個別設定（アイコン・PW変更・セッション/ログイン履歴・定型支出・固定費/定期収入・特売日・定例セット・カード引落・予算）は**ユーザー設定タブ**から行い、システム管理設定は**管理者メニュー**内で行う。

---

## 2. システム構成・技術スタック
| 層 | 技術・ライブラリ | 主な役割 |
| :--- | :--- | :--- |
| **フロントエンド** | HTML5 / CSS3 / Vanilla JS（`index.html`, `style.css`, `app.js`, PWA: `manifest.json`, `sw.js`） | 画面描画、PC/モバイル表示切替、ライト/ダークテーマ切替、SSEリアルタイム反映、横断検索（`Ctrl+K`）、PWAショートカット |
| **バックエンド** | Node.js / Express | REST API、セッション/CSRF/レート制限/監査ログ、SSE配信、定期バッチ（`node-cron`） |
| **データベース** | SQLite（`better-sqlite3`, WALモード） | レシート・明細・収入・在庫・目標・設定・監査ログ・セッションの永続化 |
| **OCR・AI** | `@huggingface/transformers`（ONNX）/ `tesseract.js` | レシート画像からの項目・金額・税率抽出、献立候補生成、家計診断 |
| **バックアップ** | `zlib` (gzip) / `crypto` (AES-256-GCM) | DB＋アップロード画像のフルアーカイブ作成・暗号化・自動検証・リストア |

---

## 3. 画面構成・ナビゲーション仕様
### 3.1 メインタブ（8画面）
1. **ホーム (`home`)**: 現在ログイン中アカウント表示、ワンタップ定型支出、期間サマリー＆月末支出予測、AIメニュー候補、期限間近・超過食材、買い物リスト、本日の収支記録、購入サイクルからの補充提案、不足ストック、貯金目標。
2. **入力 (`entry`)**: 支出（レシート登録・重複登録チェック・編集・複製・下書き・バーコード読取・画像トリミング/補正・OCR読取）と収入登録・編集の切替。
3. **履歴・収支 (`history`)**: 期間切替（月別・年別・全期間）、検索・絞り込み、収支サマリー、予算消化バー、レシート一括操作、ゴミ箱（復元・完全消去）。
4. **カレンダー (`calendar`)**: 月次カレンダー表示、日別予定/献立/メモの追加・削除、日別収支・期限内訳表示。
5. **期限・在庫 (`expiry`)**: 賞味期限管理（期限アラート・残数量ステップ・一括延長/冷凍移動/消費・完了整理）と常備品・日用品ストック管理の切替。
6. **買物リスト (`shopping`)**: 定例買い物セット一括追加、目標上限単価・優先度・予定日・担当者設定、底値ヒント、レシート入力への転送。
7. **統計・引落 (`stats`)**: 期間サマリー、月末の支出予測、AI家計診断、口座/ウォレット残高、カード引落予定＆消込、サブスク管理（年額換算＆更新アラート）、貯金目標、12ヶ月収支推移、立替精算、底値トラッカー、各種ランキング、月次・年間レポート（印刷/PDF出力）。
8. **ユーザー設定 (`usersettings`)**: アイコン選択、個人パスワード変更、アクティブセッション管理、ログイン履歴（直近30件）、ワンタップ定型支出、固定費/定期収入、特売日、定例買い物セット、カード引落スケジュール、月間/カテゴリ別予算。
- **共通**: ヘッダーおよび `Ctrl+K` から呼び出せる**横断クイック検索**を搭載。

### 3.2 ログイン画面（アカウントログイン／新規アカウント作成／管理者ログイン）
- **一般ログインモード**: アカウント名とパスワードでログインする。
- **新規アカウント作成モード**: 「✨ 新規アカウント作成」からアカウント名・パスワード・確認用パスワードを入力して新規ユーザーを作成し、自動ログインする。
- **管理者ログインモード**: 「🛡️ 管理者用ログイン」から管理者ID・管理パスワード（＋有効時はTOTP 6桁コード）で認証し、管理者メニューへ遷移する。

### 3.3 管理者メニュー（モーダル）
管理者認証解除後に以下のタブを操作できる。
- **基本・ユーザー・マスタ**: ユーザー一覧編集（名前・ロール・凍結・PWリセット・追加/削除）、JAN自動学習設定、初期値設定、ドラッグ＆ドロップ並べ替え可能なマスタ（購入者、保管場所、支出/収入カテゴリ、支払方法）。
- **JANマスタ**: JANコードの登録・更新・削除・一覧確認。
- **表記ゆれ統合**: 店舗名・商品名の表記ゆれ一括置換統合。
- **OCR設定・モデル**: OCRエンジン/モデル状態確認、無料ONNXモデルのダウンロード＆有効化、既定エンジン/モデル/最大画像サイズ/自動OCR設定。
- **システム・復元**: ストレージ/メモリ統計、空き容量・暗号化状態、DB `VACUUM`、LAN URL表示、未使用画像クリーンアップ、フルバックアップ作成/検証/復元/ダウンロード。
- **監査ログ**: 操作種別・IP・キーワード検索、ハッシュチェーン改ざん検証、CSV出力、ログ消去。
- **認証・2FA・出力・復元**: ログインロック一覧＆解除、管理者TOTP 2段階認証設定、Web認証要否設定、管理者ID/PW変更、全セッション強制無効化、CSV/JSONエクスポート、JSONドライラン検証＆インポート、全データ削除（管理者再認証＋事前スナップショット）。

---

## 4. データベース設計（主要テーブル）
- `receipts` / `items`: レシートヘッダおよび商品明細（単価、数量、残数量、税区分、値引き、カテゴリ、保管場所、賞味期限、消費/廃棄ステータス、精算負担区分）。
- `incomes`: 収入記録。
- `shopping_list`: 買い物リスト。
- `stock_items`: 常備品・日用品ストック。
- `savings_goals`: 貯金目標。
- `wallets`: 口座・電子マネー・現金残高。
- `subscriptions`: サブスクリプション契約。
- `calendar_notes`: カレンダー日付別メモ・予定。
- `deleted_trash`: 削除済みレシート・収入の一時退避（復元・完全消去対応）。
- `active_sessions`: ログインセッション管理（端末種別・IP・最終利用・失効フラグ）。
- `barcode_master`: JANバーコード商品マスタ。
- `recurring_expenses` / `recurring_incomes`: 固定費・定期収入の毎月自動計上ルール。
- `settled_card_bills` / `split_settlements`: カード引落消込および立替精算履歴。
- `audit_logs` / `login_attempts` / `password_history` / `upload_owners`: セキュリティ監査ログ（ハッシュチェーン）、試行回数ロック、パスワード履歴、画像所有権。
- `settings` / `user_settings` / `user_profiles`: 全体設定、ユーザー個別設定、ユーザー認証プロファイル。

---

## 5. 主要API一覧
- **認証・アカウント**: `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/register`, `POST /api/auth/logout`, `POST /api/admin/login`, `POST /api/admin/logout`
- **ユーザー自己管理**: `GET /api/user/login-history`, `GET /api/user/sessions`, `DELETE /api/user/sessions/:sid`, `POST /api/user/password`, `POST /api/user-settings`
- **収支・レシート・在庫・買物**: `GET/POST /api/receipts`, `PUT/DELETE /api/receipts/:id`, `PATCH /api/receipts/:receiptId/items/:itemId`, `POST /api/items/archive-finished`, `GET/POST /api/incomes`, `PUT/DELETE /api/incomes/:id`, `GET/POST/DELETE /api/shopping`, `PATCH /api/shopping/:id`, `GET/POST/PATCH/DELETE /api/stocks`, `GET/POST/PATCH/DELETE /api/goals`, `GET/POST/PATCH/DELETE /api/wallets`, `GET/POST/DELETE /api/subscriptions`, `GET/POST/DELETE /api/calendar-notes`, `GET/POST/DELETE /api/card-bills/settled`, `GET/POST/DELETE /api/settlements`, `GET /api/trash`, `POST /api/trash/:id/restore`, `DELETE /api/trash/:id`
- **OCR・AI・同期**: `POST /api/upload`, `POST /api/ocr`, `POST /api/ai-menu`, `POST /api/ai-diagnose`, `GET /api/barcodes`, `GET /api/barcodes/:code`, `GET /api/events` (SSE)
- **管理・バックアップ**: `GET/POST /api/admin/settings`, `POST /api/admin/ocr/preload`, `POST /api/admin/vacuum`, `POST /api/admin/merge-stores`, `POST /api/admin/merge-items`, `POST /api/admin/cleanup-images`, `POST /api/admin/backup`, `GET /api/admin/backups/:filename`, `POST /api/admin/backups/verify`, `POST /api/admin/restore`, `POST /api/admin/totp/setup`, `POST /api/admin/revoke-sessions`, `GET /api/admin/locks`, `POST /api/admin/locks/unlock`, `GET/DELETE /api/admin/audit-logs`, `GET /api/admin/audit-logs/verify-chain`, `POST /api/import/dry-run`, `POST /api/import`

---

## 6. セキュリティ・運用仕様
- **パスワード保護**: `scrypt` によるソルト付きハッシュ化、最小文字数制限、一般脆弱パスワードの拒否、アカウント名同一PWの禁止、過去世代PWの再利用制限。
- **防御機構**: ログイン試行回数制限（5回失敗で5分ロック）、CSRFトークン＋`X-Requested-With`＋Origin/Referer検証、レート制限、画像マジックナンバー検証、パストラバーサル防止、機微文字列マスキング。
- **暗号化・バックアップ**: 任意で画像ファイル・機微フィールド・フルバックアップアーカイブの暗号化に対応し、作成時整合性検証およびリストア前自動スナップショット退避を行う。
