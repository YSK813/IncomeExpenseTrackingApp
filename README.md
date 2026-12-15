# レシート＆賞味期限管理アプリ（IncomeExpenseTrackingApp）システム仕様書

## 1. システム概要

### 1.1 目的・コンセプト
本システムは、日々のレシート（支出）・収入・食材の賞味期限・日用品ストック・買い物リスト・口座/ウォレット残高・サブスクリプション・貯金目標を一元管理するセルフホスト型（ローカルLAN / プライベートサーバー向け）Webアプリケーション（PWA対応）である。
外部クラウドへレシート画像や家計データを送信せず、ローカル環境で動作するマルチモーダルAI（ONNX / Transformers.js）およびTesseract.jsによるレシート自動OCR解析、JANバーコードマスタ学習、ポイント還元や複数人立替精算を考慮した家計分析機能を備える。

### 1.2 技術スタック・動作環境
* **ランタイム**: Node.js (CommonJS, 推奨 v18 / v20 / v22 LTS)
* **Webフレームワーク**: Express
* **データベース**: SQLite3 (`better-sqlite3`, WALモード有効, 外部キー制約有効)
* **AI / OCRエンジン**:
  * `@huggingface/transformers`（ローカルONNXマルチモーダルモデル: `onnx-community/Qwen3.5-2B-ONNX`, `onnx-community/Qwen2.5-VL-3B-Instruct-ONNX`, `onnx-community/Qwen3.5-0.8B-ONNX`, `onnx-community/gemma-3-4b-it-ONNX` 等）
  * `tesseract.js`（日英 `eng+jpn` テキスト認識フォールバック）
* **フロントエンド**: バニラ HTML5 / CSS3 / JavaScript（シングルファイルSPA構成 `public/index.html` + PWA `sw.js`, `manifest.json`）
* **リアルタイム通信**: Server-Sent Events (SSE)
* **バッチ・スケジューラ**: `node-cron`（定期収支の自動計上、日次バックアップ、期限切れ未紐づけ画像整理、監査ログローテーション）
* **CLIユーティリティ**: `decrypt-backup.js`（暗号化バックアップ復号）、`download_model.js`（AIモデル事前ダウンロード）

---

## 2. ディレクトリ・ファイル構成

```text
IncomeExpenseTrackingApp-main/
├── README.md                  # リポジトリ概要
├── .gitignore                 # Git除外設定（node_modules, data, uploads, backups, models, tessdata, .env 等）
└── src/
    ├── .env.sample            # 環境変数サンプル設定
    ├── package.json           # 依存パッケージ・npmスクリプト定義
    ├── package-lock.json      # 依存パッケージロックファイル
    ├── server.js              # Expressサーバー・API・DB・認証・スケジューラ・バックアップ本体
    ├── ocr.js                 # ローカルAI / Tesseract OCR解析・AI献立/家計診断・マスキングモジュール
    ├── decrypt-backup.js      # 暗号化バックアップ（.enc）復号CLIツール
    ├── download_model.js      # ローカルAIモデルの事前ダウンロードスクリプト
    └── public/
        ├── index.html         # フロントエンドSPA（8タブUI・状態管理・API通信・モーダル群）
        ├── manifest.json      # PWAマニフェスト（アプリ名・表示モード・テーマカラー・アイコン）
        ├── sw.js              # Service Worker（静的アセットキャッシュ・オフラインフォールバック）
        └── icon.svg           # アプリアイコン
```

---

## 3. アーキテクチャ・画面構成・データフロー

### 3.1 全体アーキテクチャ
* **プレゼンテーション層（ブラウザ / PWA）**:
  * PCモード（左サイドバー＋広域グリッド）とモバイルモード（下部8タブナビゲーション＋レスポンシブグリッド）の自動/手動切替。
  * ライト/ダークテーマの自動（`prefers-color-scheme`）および手動切替。
  * 入力途中レシートの `localStorage` 自動下書き保存・復元。
  * SSE（`GET /api/events`）による同一ユーザー内の他タブ・他端末リアルタイム同期。
* **アプリケーション層（Express / `server.js`）**:
  * 認証・認可ミドルウェア、CSRFトークン検証、レート制限、ジオフェンシング/夜間ロック制御。
  * RESTful APIによるCRUD操作、トランザクション制御、ごみ箱退避、フルバックアップ作成・検証・復元。
* **AI / 解析層（`ocr.js`）**:
  * 推論キュー（直列実行キュー）によるメモリ競合・同時実行過負荷の防止。
  * 画像リサイズ（長辺上限＆28pxアライメント）とJSON構造化パース、失敗時のTesseractフォールバック。
  * 個人情報・カード番号・電話番号の自動マスキング。
* **永続化層（SQLite + ファイルストレージ）**:
  * `data/receipts.db`（WALモード・パーミッション `0600`、`data/` は `0700`）。
  * `uploads/`（レシート画像保存・AES-256-GCM保存時暗号化対応）。
  * `backups/`（フルアーカイブ `.rmbak` / 暗号化 `.rmbak.enc` および任意ミラー先 `BACKUP_MIRROR_DIR`）。
  * `models/`、`tessdata/`（AIモデル・言語データキャッシュ）。

### 3.2 フロントエンド画面（8タブ）構成
1. **ホーム（`home`）**:
   * ログイン中アカウント表示バナー（アイコン・アカウント名・切替/設定導線）、本日の特売日バナー。
   * ワンタップ定型支出ボタン群。
   * サマリーカード（今月の支出/残予算/1日目安、期限間近・超過件数、未購入買い物件数、次回未引落予定額）。
   * AIメニュー候補提案パネル（調理時間・調理法・ジャンル・栄養条件・NG食材指定、不足食材の買い物リスト追加）。
   * 期限間近・超過食材リスト（`-1消費` / `全消費` / `廃棄`）、未購入買い物リスト、本日の収支記録、不足常備品、貯金目標進捗。
2. **入力（`entry`）**:
   * 「支出（レシート登録）」と「収入（給与・臨時収入）」のモード切替。
   * ワンタップ定型支出、自然文テキストからのクイック分解入力、下書き復元バナー。
   * レシート基本情報（購入日・店舗名・購入者・支払方法）、写真アップロード・トリミング補正・OCRエンジン/モデル選択・手動読み取り。
   * 全体割引（金額・理由）・付与還元ポイント・消費税内訳（内税/外税・8%/10%対象額＆税額・自動計算）・保証期限/シリアル番号・合計手動調整・メモ・未確定保存/確定保存。
   * 購入商品明細リスト（JANコード・商品名・単価・数量・税率・個別値引き・カテゴリ・保管場所・賞味期限・精算区分/負担者/指定負担額）。
3. **履歴・収支（`history`）**:
   * 期間切替（月別前後移動・年別・全期間）および検索・カテゴリ・支払方法・購入者フィルタ。
   * 期間収支サマリー（収入・支出・実質収支バランス）、未確定レシート一覧、月間予算＆カテゴリ別予算プログレスバー、収入一覧、カテゴリ別支出バー。
   * 一括操作ツールバー（支払方法一括変更・カテゴリ一括変更・一括削除）、レシートカード一覧（詳細閲覧・複製・編集・削除）、ごみ箱（復元・完全消去）。
4. **カレンダー（`calendar`）**:
   * 月間カレンダーグリッド（日付ごとの予定メモ・特売日・収入・支出・賞味期限件数表示）。
   * 選択日の予定/献立/メモ追加・削除および収支・期限詳細表示。
5. **期限・在庫（`expiry`）**:
   * 「賞味期限管理」と「常備品・日用品ストック」のサブタブ切替。
   * 保管場所・ステータスフィルタ、残数量ステッパー（`－` / `＋` / `-1消費` / `全消費` / `消費＋買物` / `＋買物再登録` / `廃棄`）、一括期限延長（+3日/+7日）・冷凍移動（+30日）・一括消費、完了済み履歴整理、冷凍保存ガイド検索、AIメニュー候補・外部レシピ検索。
   * 常備品ストック登録・残量ステータス切替（十分/わずか/切れ）・一括棚卸し・買い物リスト追加。
6. **買物リスト（`shopping`）**:
   * 定例買い物セットの一括追加、JANバーコード読取追加、商品名・目標上限単価・購入条件メモ・カテゴリ・優先度・予定日・数量入力。
   * 底値・廃棄履歴ヒント表示、未購入概算合計、並べ替え（優先度・登録順 / 売り場カテゴリ別 / 底値店舗別）、担当者割り振り、数量ステッパー、テキスト一括コピー、チェック済みのレシート入力転送・削除。
7. **統計・引落（`stats`）**:
   * 期間切替および印刷/PDF保存ボタン。
   * 期間サマリー（対象期間・実質収支差額・食材消費率・廃棄損失額）、AI家計診断。
   * 口座・電子マネー・現金残高トラッカー、クレジットカード/後払い引き落とし予定額（引落済消込対応）、サブスクリプション一覧・更新日アラート、貯金目標（積立ゴール）。
   * 過去12ヶ月収支推移グラフ、購入者別支出＆未精算立替バランス（推奨精算ルート算出・精算済記録）、底値・店舗別価格トラッカー、店舗別ランキング（実質還元率）、支払方法別・カテゴリ別支出、よく廃棄する食材ランキング・廃棄商品履歴。
8. **ユーザー設定（`usersettings`）**:
   * 「アイコン・PW・セッション・履歴」「定型支出・固定費・定期収入・特売・セット」「カード引落・予算」のサブタブ構成。
   * アカウントアイコン選択、個人パスワード変更（強度メーター・履歴再利用防止）、アクティブセッション一覧（端末別ログアウト）、自分のログイン履歴（直近30件）。
   * 定型支出プリセット、固定費・定期収入の追加/編集/今月スキップ/有効切替/削除/即時反映、特売日ルール、定例買い物セット、月間予算・期限アラート日数・カード引落スケジュール・カテゴリ別予算の設定。

### 3.3 管理者モーダル（7タブ）構成
1. **基本・ユーザー・マスタ**: ユーザーアカウント追加/名称変更/ロール（`member` / `readonly`）/凍結/PWリセット/削除、JAN自動学習スイッチ、初期税区分/購入者/支払方法、ドラッグ＆ドロップ並び替え対応マスタタグ編集。
2. **JANマスタ**: JANコード・商品名・単価・税率・カテゴリ・保管場所・賞味目安日数の登録/更新および一覧・削除。
3. **表記ゆれ統合**: 店舗名・商品名の一括置換統合。
4. **OCR設定・モデル**: OCRエンジン/モデルのロード状況・キャッシュ容量表示、無料AIモデル選択・特徴カード表示・ダウンロード＆利用開始、既定エンジン/モデル/最大画像サイズ/自動OCR設定。
5. **システム・復元**: レシート/収入件数・バックアップ容量・DBサイズ/RSS・画像容量・ディスク空き容量・暗号化状態表示、DB最適化（`VACUUM`）、LANアクセスURL表示、未使用画像クリーンアップ、フルバックアップ作成・検証・復元・ダウンロード。
6. **監査ログ**: 操作種別・IP・キーワード検索、ハッシュチェーン改ざん検証、CSV出力、再読込、履歴消去。
7. **認証・2FA・出力・復元**: ログイン試行ロック一覧と手動解除、管理者TOTP 2段階認証の発行/有効化/無効化、Webログイン認証要否設定、管理者ユーザー名/PW変更、全セッション強制無効化、期間指定CSV/JSONエクスポート、JSONドライラン検証付きインポート、全データ削除（再認証＆事前スナップショット）。

---

## 4. 機能詳細仕様

### 4.1 認証・セキュリティ機能
1. **パスワードハッシュ化・検証・ポリシー**
   * パスワードは `scrypt$<salt>$<derivedHex>` 形式でハッシュ化し、検証時は `crypto.timingSafeEqual` を使用。
   * 最低文字数（`MIN_PASSWORD_LENGTH`、既定8文字）制限、一般脆弱パスワード・同一文字繰り返し・アカウント名と同一の拒否、直近世代（`PASSWORD_HISTORY_LIMIT`）の再利用禁止。
   * 初期パスワード使用時の警告バナー表示、および最終変更日からの経過日数（90日以上）に応じた変更リマインダー表示。
2. **セッション・CSRF・ブルートフォース対策**
   * ログイン時に `active_sessions` レコードを発行し、端末種別・IP・作成日時・最終利用日時を記録。`rm_auth` / `rm_sid` / `rm_user` / `rm_csrf` Cookieを発行（`SameSite=Lax`, `HttpOnly`、HTTPS/公開モード時は `Secure`）。
   * 状態変更系（`POST`, `PUT`, `PATCH`, `DELETE`）APIでは `Origin` / `Referer` のホスト一致検証、`X-Requested-With` ヘッダー必須化、および `rm_csrf` Cookieと `X-CSRF-Token` ヘッダーの照合を実施。
   * 一般ログイン・管理者ログインともに、5回連続失敗で5分間のロック（IP単位およびアカウント×IP単位）を適用。ロック状態の確認および管理者による手動解除が可能。
3. **2段階認証（TOTP）・重要操作再認証・アクセス制限**
   * 管理者は `otpauth://totp/...`（SHA-1, 6桁, 30秒ステップ, 前後1ステップ許容）によるTOTP 2段階認証を有効化可能。
   * 全データ削除・バックアップ復元・全セッション強制無効化などの高リスク操作では、管理パスワードの再入力（および任意の操作理由）を要求し、実行前に自動スナップショットを退避。
   * 環境変数による許可IPリスト（`ALLOWED_IPS`）、外部アクセス時の日本国ヘッダ（`REQUIRE_JP_COUNTRY`）、夜間ロック時間帯（`NIGHT_LOCK_START_HOUR`〜`NIGHT_LOCK_END_HOUR`）、セキュリティプロファイル（`lan` / `public`）によるCSP/HSTS/COOP/CORP制御をサポート。
4. **保存時暗号化・マスキング・監査ログ**
   * `FILE_ENCRYPTION_KEY` 設定時、アップロード画像は `RMENC101` ヘッダ＋AES-256-GCMで暗号化保存され、`GET /uploads/:filename` 経由で権限確認後に復号配信。
   * `FIELD_ENCRYPTION_KEY` 設定時、レシートメモ・シリアル番号・収入メモ・貯金目標メモ・サブスクメモは `encv1:` プレフィックス付きAES-256-GCMで暗号化保存。
   * OCR生テキスト内の13〜16桁カード番号、電話番号、会員番号は自動マスキング。
   * 監査ログは直前レコードのハッシュを連結したSHA-256チェーン（`chain_hash`）を持ち、`GET /api/admin/audit-logs/verify-chain` で改ざん有無を検証可能。

### 4.2 収支入力・OCR・バーコード・定期計上
1. **レシート計算ロジック**
   * 商品小計：`数量 × 単価`（単価は返品・返金向けにマイナス値も許容）に対して個別値引き（円引または%引）を適用後、`ex8` は `Math.floor(base * 1.08)`、`ex10` は `Math.floor(base * 1.10)`、`inc` はそのまま算出。
   * レシート合計：`manualTotal` が数値指定されていればその値、未指定なら `商品小計合計 - 全体割引額`。
   * 実質負担額：`レシート合計 - 付与・還元ポイント`。明細合計と手動/OCR合計に1円以上の差額がある場合は警告を表示。
2. **OCR解析仕様**
   * `transformers` エンジンでは画像を指定長辺（既定1260px）以下に縮小し、縦横を28の倍数にアライメントしてマルチモーダルモデルへ入力。日付・店舗名・支払方法・全体割引・還元ポイント・税区分・8%/10%対象額＆税額・合計・商品明細をJSON形式で抽出。
   * `tesseract` エンジンでは `eng+jpn` 言語データを用いてテキスト認識し、正規表現ベースで日付・店舗名・支払方法・税内訳・割引・合計・明細行を抽出。
3. **定期支出・定期収入の自動計上**
   * 毎日 `00:15`（JST）の cron ジョブおよびサーバー起動時に有効なルールを評価。毎月の計上日（月末超えは当月末日に補正）到達時、または手動即時反映実行時に、当月未計上分を計上し `last_posted_ym` を更新。当月分のスキップ機能にも対応。

### 4.3 賞味期限・常備品ストック・献立・家計分析
1. **期限管理と残数量管理**
   * 購入時の数量（`qty`）と残数量（`remaining_qty`）を管理。一部消費（`-1`）で残数が減り、0になると自動的に `consumed`（消費済み）へ遷移。`consumed` / `wasted` ステータス変更で残数は `0`、`active` へ戻すと `qty` に復元。
2. **立替精算ルート計算**
   * 複数購入者（`payers`）が存在し、直近の精算記録（`split_settlements`）以降のデータについて、各購入者の支払額と明細ごとの精算区分（`equal`: 均等割り、`sole`: 指定者全額負担、`fixed`: 指定者へ金額指定・残余は他者均等）に基づく負担額を算出。受取予定者と支払予定者の差額から最小送金ルートを生成し、送金単位または全件単位での精算済み記録が可能。
3. **カード引落予定額計算**
   * `paymentSchedules` で有効化された支払方法ごとに、締め日（31指定時は各月末）と引き落とし月オフセット（0: 当月 / 1: 翌月 / 2: 翌々月）・引き落とし日から対象集計期間（前回締め日翌日〜今回締め日）を算出し、該当期間・該当支払方法の確定レシート合計を集計。`settled_card_bills` に記録された引落済サイクルを区別表示。

---

## 5. データベーススキーマ仕様

主要テーブルと役割は以下の通り。

* `receipts`: レシートヘッダ（`id`, `user_id`, `date`, `store`, `payer`, `payment_method`, `overall_discount`, `overall_discount_reason`, `reward_points`, `tax_type`, `tax8_base`, `tax8_amount`, `tax10_base`, `tax10_amount`, `manual_total`, `warranty_until`, `serial_number`, `memo`, `image_path`, `is_draft`, `created_at`）
* `items`: レシート商品明細（`id`, `receipt_id` [FK -> `receipts.id` ON DELETE CASCADE], `jan_code`, `name`, `unit_price`, `qty`, `remaining_qty`, `tax_mode`, `discount_val`, `discount_type`, `category`, `storage`, `expiry_date`, `status`, `split_mode`, `split_payer`, `split_amount`）
* `incomes`: 収入記録（`id`, `user_id`, `date`, `title`, `category`, `amount`, `receiver`, `memo`, `created_at`）
* `shopping_list`: 買い物リスト（`id`, `user_id`, `jan_code`, `name`, `note`, `target_price`, `priority`, `planned_date`, `assignee`, `category`, `storage`, `qty`, `checked`, `created_at`）
* `stock_items`: 常備品ストック（`id`, `user_id`, `name`, `category`, `storage`, `level`, `note`, `updated_at`, `created_at`）
* `savings_goals`: 貯金目標（`id`, `user_id`, `title`, `target_amount`, `saved_amount`, `deadline`, `memo`, `created_at`）
* `wallets`: 口座・ウォレット残高（`id`, `user_id`, `name`, `kind`, `balance`, `updated_at`, `created_at`）
* `subscriptions`: サブスクリプション（`id`, `user_id`, `name`, `amount`, `cycle`, `next_billing_date`, `payment_method`, `memo`, `created_at`）
* `calendar_notes`: カレンダーメモ（`id`, `user_id`, `date`, `title`, `kind`, `created_at`）
* `deleted_trash`: 削除済みデータごみ箱（`id`, `user_id`, `kind`, `payload_json`, `deleted_at`）
* `active_sessions`: アクティブセッション（`id`, `user_id`, `ip`, `device_label`, `created_at`, `last_seen_at`, `revoked`）
* `barcode_master`: JANコードマスタ（`jan_code` PK, `name`, `unit_price`, `tax_mode`, `category`, `storage`, `shelf_days`, `updated_at`）
* `recurring_expenses`: 固定費自動計上ルール（`id`, `user_id`, `title`, `store`, `amount`, `day_of_month`, `payer`, `payment_method`, `category`, `active`, `last_posted_ym`）
* `recurring_incomes`: 定期収入自動計上ルール（`id`, `user_id`, `title`, `category`, `amount`, `day_of_month`, `receiver`, `memo`, `active`, `last_posted_ym`）
* `settled_card_bills`: カード引落済記録（`id`, `user_id`, `method`, `pay_date`, `amount`, `settled_at`）
* `split_settlements`: 立替精算済記録（`id`, `user_id`, `settled_date`, `from_payer`, `to_payer`, `amount`, `memo`, `created_at`）
* `audit_logs`: 監査ログ（`id` AUTOINCREMENT, `timestamp`, `ip`, `action`, `detail`, `chain_hash`）
* `login_attempts`: ログイン失敗回数・ロック状態（`key` PK, `count`, `lock_until`, `updated_at`）
* `upload_owners`: アップロード画像所有者管理（`filename` PK, `user_id`, `created_at`）
* `password_history`: パスワード変更履歴（`id` AUTOINCREMENT, `scope_key`, `password_hash`, `changed_at`）
* `settings`: システム全体設定（`key` PK, `value`）
* `user_settings`: ユーザー別設定（`user_id` PK, `settings_json`, `value_json`, `updated_at`）
* `user_profiles`: ユーザー認証・表示名・トークン世代（`user_id` PK, `display_name`, `password_hash`, `token_version`, `updated_at`）

---

## 6. APIエンドポイント仕様一覧

### 6.1 認証・セッション・ユーザー管理
| メソッド | パス | 認証 | 説明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | 不要 | ヘルスチェック（`{ ok: true }`） |
| `GET` | `/api/auth/status` | 不要 | 認証要否・ログイン状態・管理者権限・ロール・表示ユーザー情報取得 |
| `POST` | `/api/auth/login` | 不要 | 一般アカウントログイン（Cookie発行・失敗回数記録） |
| `POST` | `/api/auth/logout` | 不要 | ログアウト（セッション無効化・Cookieクリア） |
| `POST` | `/api/admin/login` | 不要 | 管理者ログイン（ユーザー名・PW・任意TOTPコード検証） |
| `POST` | `/api/admin/logout` | 不要 | 管理者ロック解除（`rm_admin` クリア） |
| `GET` | `/api/user/sessions` | 要認証 | 自ユーザーのアクティブセッション一覧取得 |
| `DELETE` | `/api/user/sessions/:sid` | 要認証 | 指定セッションのログアウト（無効化） |
| `GET` | `/api/user/login-history` | 要認証 | 自ユーザーのログイン履歴（直近30件）取得 |
| `POST` | `/api/user/password` | 要認証 | 自アカウントのパスワード変更 |

### 6.2 設定・収支・OCR・AI・同期
| メソッド | パス | 認証 | 説明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/settings` | 要認証 | 現在のユーザー設定・マスタ・OCR設定取得 |
| `POST` | `/api/user-settings` | 要認証 | 自ユーザーの個別設定保存 |
| `GET` | `/api/events` | 要認証 | リアルタイム更新通知用SSEストリーム |
| `POST` | `/api/upload` | 要認証 | レシート画像アップロード（マジックバイト検証・任意暗号化） |
| `GET` | `/uploads/:filename` | 要認証 | 所有者/管理者検証後の画像配信（暗号化時は復号配信） |
| `POST` | `/api/ocr` | 要認証 | レシート画像OCR解析（`transformers` / `tesseract`） |
| `POST` | `/api/ai-menu` | 要認証 | 在庫食材・条件に基づくAI献立候補生成 |
| `POST` | `/api/ai-diagnose` | 要認証 | 指定期間のAI家計診断レポート生成 |
| `GET` / `POST` | `/api/receipts` | 要認証 | レシート一覧取得 / レシート新規登録 |
| `PUT` / `DELETE` | `/api/receipts/:id` | 要認証 | レシート更新 / レシート削除（ごみ箱へ移動） |
| `DELETE` | `/api/receipts` | 要管理者 | 対象ユーザーの全レシート・全収入削除（再認証要・事前退避） |
| `PATCH` | `/api/receipts/:receiptId/items/:itemId` | 要認証 | 商品明細のステータス変更または残数量増減 |
| `POST` | `/api/items/archive-finished` | 要認証 | 消費済・廃棄済の期限管理明細の一括削除 |
| `GET` / `POST` | `/api/incomes` | 要認証 | 収入一覧取得 / 収入新規登録 |
| `PUT` / `DELETE` | `/api/incomes/:id` | 要認証 | 収入更新 / 収入削除（ごみ箱へ移動） |

### 6.3 買い物・在庫・目標・口座・サブスク・カレンダー・定期・精算・ごみ箱
| メソッド | パス | 認証 | 説明 |
| :--- | :--- | :--- | :--- |
| `GET` / `POST` / `DELETE` | `/api/shopping` | 要認証 | 買い物リスト取得 / 追加 / 一括削除（`?onlyChecked=1` 対応） |
| `PATCH` / `DELETE` | `/api/shopping/:id` | 要認証 | 買い物アイテム更新（チェック/数量/担当）/ 削除 |
| `GET` / `POST` | `/api/stocks` | 要認証 | 常備品ストック一覧取得 / 追加 |
| `PATCH` / `DELETE` | `/api/stocks/:id` | 要認証 | ストック残量・メモ更新 / 削除 |
| `GET` / `POST` | `/api/goals` | 要認証 | 貯金目標一覧取得 / 追加 |
| `PATCH` / `DELETE` | `/api/goals/:id` | 要認証 | 積立額加算・更新 / 削除 |
| `GET` / `POST` | `/api/wallets` | 要認証 | ウォレット一覧取得 / 追加 |
| `PATCH` / `DELETE` | `/api/wallets/:id` | 要認証 | ウォレット残高増減・更新 / 削除 |
| `GET` / `POST` | `/api/subscriptions` | 要認証 | サブスク一覧取得 / 登録 |
| `DELETE` | `/api/subscriptions/:id` | 要認証 | サブスク削除 |
| `GET` / `POST` | `/api/calendar-notes` | 要認証 | カレンダーメモ一覧取得 / 追加 |
| `DELETE` | `/api/calendar-notes/:id` | 要認証 | カレンダーメモ削除 |
| `GET` / `POST` | `/api/recurring` | 要認証 | 固定費ルール一覧取得 / 追加 |
| `PUT` / `PATCH` / `DELETE` | `/api/recurring/:id` | 要認証 | 固定費ルール更新 / 有効切替 / 削除 |
| `POST` | `/api/recurring/:id/skip-month` | 要認証 | 固定費ルールの当月自動計上スキップ |
| `GET` / `POST` | `/api/recurring-incomes` | 要認証 | 定期収入ルール一覧取得 / 追加 |
| `PUT` / `PATCH` / `DELETE` | `/api/recurring-incomes/:id` | 要認証 | 定期収入ルール更新 / 有効切替 / 削除 |
| `POST` | `/api/recurring-incomes/:id/skip-month` | 要認証 | 定期収入ルールの当月自動計上スキップ |
| `POST` | `/api/recurring/run` | 要認証 | 未計上の固定費・定期収入を今月分へ即時反映 |
| `GET` / `POST` | `/api/card-bills/settled` / `/api/card-bills/settle` | 要認証 | 引落済カード明細取得 / 引落済登録 |
| `DELETE` | `/api/card-bills/settled/:id` | 要認証 | 引落済解除 |
| `GET` / `POST` | `/api/settlements` | 要認証 | 立替精算済記録取得 / 登録 |
| `DELETE` | `/api/settlements/:id` | 要認証 | 立替精算済記録削除 |
| `GET` | `/api/trash` | 要認証 | ごみ箱一覧取得 |
| `POST` / `DELETE` | `/api/trash/:id/restore` / `/api/trash/:id` | 要認証 | ごみ箱データ復元 / 完全消去 |
| `GET` / `POST` | `/api/barcodes` / `/api/barcodes/:code` | 要認証 / 登録削除は要管理者 | JANバーコードマスタ照会・一覧 / 登録更新 / 削除 |

### 6.4 管理者専用エンドポイント
| メソッド | パス | 認証 | 説明 |
| :--- | :--- | :--- | :--- |
| `GET` / `POST` | `/api/admin/settings` | 要管理者 | 管理者設定取得 / 更新（ユーザー管理・マスタ・OCR設定・管理者認証情報） |
| `POST` | `/api/admin/ocr/preload` | 要管理者 | AIモデルダウンロードまたはOCRエンジンの事前ロード |
| `POST` | `/api/admin/vacuum` | 要管理者 | SQLite WALチェックポイントおよび `VACUUM` 実行 |
| `POST` | `/api/admin/merge-stores` | 要管理者 | 店舗名表記ゆれ一括統合 |
| `POST` | `/api/admin/merge-items` | 要管理者 | 商品名表記ゆれ一括統合 |
| `POST` | `/api/admin/cleanup-images` | 要管理者 | 未使用アップロード画像の一括削除 |
| `GET` / `POST` | `/api/admin/locks` / `/api/admin/locks/unlock` | 要管理者 | ログインロック一覧取得 / 手動ロック解除 |
| `POST` | `/api/admin/totp/setup` | 要管理者 | 管理者TOTP 2段階認証の秘密鍵発行・有効化・無効化 |
| `POST` | `/api/admin/revoke-sessions` | 要管理者 | 全セッション強制無効化（再認証要） |
| `GET` / `DELETE` | `/api/admin/audit-logs` | 要管理者 | 監査ログ検索取得 / 全消去 |
| `GET` | `/api/admin/audit-logs/verify-chain` | 要管理者 | 監査ログハッシュチェーン改ざん検証 |
| `POST` | `/api/admin/backup` | 要管理者 | フルバックアップ作成・整合性検証・任意ミラー保存 |
| `GET` | `/api/admin/backups/:filename` | 要管理者 | バックアップファイルダウンロード |
| `POST` | `/api/admin/backups/verify` | 要管理者 | バックアップファイルの復号・整合性・件数差分検証 |
| `POST` | `/api/admin/restore` | 要管理者 | バックアップからのDB＆画像リストア（再認証要・事前退避） |
| `POST` | `/api/import/dry-run` | 要管理者 | JSONインポートのドライラン検証・重複疑い・未登録マスタ確認 |
| `POST` | `/api/import` | 要管理者 | JSONデータのマージまたは上書きインポート |

---

## 7. 環境変数・CLIツール・運用手順

### 7.1 主要環境変数（`.env`）
| 変数名 | 既定値 | 説明 |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTPサーバー待受ポート |
| `BIND_HOST` | `0.0.0.0` | バインドホストアドレス |
| `APP_PIN` | `1234` | 初期ユーザーパスワード（初回起動・移行時） |
| `ADMIN_USERNAME` | `admin` | 初期管理者ユーザー名 |
| `ADMIN_PASSWORD` | `admin1234` | 初期管理者パスワード |
| `SESSION_SECRET` | 自動生成 | トークン/CSRF署名鍵（本番環境は32文字以上推奨） |
| `TRUST_PROXY` | `false` | リバースプロキシ配下での信頼設定（`true`, `false`, 数値, IP/CIDR） |
| `COOKIE_SECURE` | `auto` | Cookie `Secure` フラグ制御（`auto` / `true` / `false`） |
| `SESSION_MAX_AGE_SEC` | `2592000` | ログインCookie有効期間（秒・既定30日） |
| `MIN_PASSWORD_LENGTH` | `8` | 最小パスワード文字数（4〜128） |
| `PASSWORD_HISTORY_LIMIT` | `3` | パスワード再利用禁止世代数（0〜10） |
| `AUDIT_LOG_RETENTION_DAYS` | `90` | 監査ログ保持日数（0で日数制限なし、最大500件） |
| `UPLOAD_RETENTION_DAYS` | `0` | アップロード画像保持日数（0で自動期限削除なし） |
| `OCR_TIMEOUT_MS` | `120000` | OCR・AI処理タイムアウト時間（ミリ秒） |
| `SECURITY_PROFILE` | `lan` | セキュリティプロファイル（`lan` / `public`） |
| `ALLOWED_IPS` | 未設定 | カンマ区切りのアクセス許可IPリスト |
| `REQUIRE_JP_COUNTRY` | `false` | `cf-ipcountry` / `x-country-code` による日本国外ブロック（`true`/`false`） |
| `NIGHT_LOCK_START_HOUR` / `NIGHT_LOCK_END_HOUR` | `0` / `0` | 夜間ロック時間帯（JST時・同一値で無効） |
| `BACKUP_DIR` | `./backups` | バックアップ保存ディレクトリ |
| `BACKUP_CRON` | `0 3 * * *` | 自動バックアップcron式 |
| `BACKUP_MAX_FILES` | `20` | バックアップ保持世代数 |
| `BACKUP_ENCRYPT_KEY` | 未設定 | バックアップAES-256-GCM暗号化パスフレーズ |
| `BACKUP_MIRROR_DIR` | 未設定 | バックアップ自動ミラーリング先ディレクトリ |
| `FILE_ENCRYPTION_KEY` | 未設定 | アップロード画像AES-256-GCM保存時暗号化キー |
| `FIELD_ENCRYPTION_KEY` | 未設定 | DB機微テキスト欄AES-256-GCM暗号化キー |
| `LOCAL_ONNX_MODEL` | `onnx-community/Qwen2.5-VL-3B-Instruct-ONNX` | 既定ローカルONNXモデルID |
| `LOCAL_ONNX_DEVICE` | `cpu` | ONNX推論デバイス（`cpu` / `webgpu` / `cuda` / `dml`） |
| `OCR_MAX_IMAGE_SIDE` | `1260` | OCR解析時画像長辺上限（px） |

### 7.2 付属CLIスクリプト
* `node download_model.js` : 指定または既定のローカルAIモデルを事前ダウンロードし、`models/` キャッシュに格納する。
* `node decrypt-backup.js <暗号化ファイル.enc> [出力ファイル] [パスフレーズ]` : `BACKUP_ENCRYPT_KEY` で暗号化されたバックアップ（`RMBKENC1`）を復号し、アーカイブ（`RMBKARC1`）またはSQLite DBファイルへ復元する。

### 7.3 起動・運用時の留意点
1. 初回起動時は `.env.sample` を `.env` にコピーし、初期パスワード（`APP_PIN`, `ADMIN_PASSWORD`）および `SESSION_SECRET` を安全な値へ変更することを推奨する。
2. ローカルAI（ONNX）モデルを利用する場合は、十分なディスク空き容量（モデルあたり約0.7〜4.2GB）とメモリを確保する。
3. リバースプロキシ経由でHTTPS公開する場合は `TRUST_PROXY` と `SECURITY_PROFILE=public`（または `COOKIE_SECURE=true`）を適切に設定し、`SameSite=Lax` + `Secure` CookieおよびCSRFヘッダが正常に送受信されることを確認する。