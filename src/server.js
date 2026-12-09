require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const cron = require('node-cron');
const webpush = require('web-push');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  recognizeReceipt,
  generateMenuCandidates,
  diagnoseHousehold
} = require('./ocr');

const app = express();
const PORT = process.env.PORT || 3000;
const ENV_APP_PASSWORD = (process.env.APP_PIN || '1234').trim();
const ENV_ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const ENV_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || 'admin1234').trim();
const NOTIFY_CRON = process.env.NOTIFY_CRON || '0 8 * * *';
const BACKUP_CRON = process.env.BACKUP_CRON || '0 3 * * *';

const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 5 * 60 * 1000;

const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const BACKUP_DIR = path.join(__dirname, 'backups');
const DB_PATH = path.join(DATA_DIR, 'receipts.db');

[DATA_DIR, UPLOAD_DIR, BACKUP_DIR].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

// --- SQLite 初期化 ---
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS receipts (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    date TEXT NOT NULL,
    store TEXT NOT NULL,
    payer TEXT DEFAULT '自分',
    payment_method TEXT DEFAULT '現金',
    overall_discount INTEGER DEFAULT 0,
    overall_discount_reason TEXT DEFAULT '',
    tax_type TEXT DEFAULT '内税',
    tax8_base INTEGER,
    tax8_amount INTEGER,
    tax10_base INTEGER,
    tax10_amount INTEGER,
    manual_total INTEGER,
    memo TEXT DEFAULT '',
    image_path TEXT DEFAULT '',
    is_draft INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    receipt_id TEXT NOT NULL,
    jan_code TEXT DEFAULT '',
    name TEXT NOT NULL,
    unit_price INTEGER DEFAULT 0,
    qty INTEGER DEFAULT 1,
    remaining_qty INTEGER,
    tax_mode TEXT DEFAULT 'inc',
    discount_val INTEGER DEFAULT 0,
    discount_type TEXT DEFAULT 'yen',
    category TEXT DEFAULT 'その他',
    storage TEXT DEFAULT '冷蔵',
    expiry_date TEXT DEFAULT '',
    status TEXT DEFAULT 'active',
    split_mode TEXT DEFAULT 'equal',
    split_payer TEXT DEFAULT '',
    split_amount INTEGER,
    FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS incomes (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    date TEXT NOT NULL,
    title TEXT NOT NULL,
    category TEXT DEFAULT '給与・バイト',
    amount INTEGER NOT NULL,
    receiver TEXT DEFAULT '自分',
    memo TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS shopping_list (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    jan_code TEXT DEFAULT '',
    name TEXT NOT NULL,
    note TEXT DEFAULT '',
    category TEXT DEFAULT 'その他',
    storage TEXT DEFAULT '冷蔵',
    qty INTEGER DEFAULT 1,
    checked INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS stock_items (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    name TEXT NOT NULL,
    category TEXT DEFAULT '日用品',
    storage TEXT DEFAULT '常温',
    level TEXT DEFAULT 'full',
    note TEXT DEFAULT '',
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS savings_goals (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    title TEXT NOT NULL,
    target_amount INTEGER NOT NULL,
    saved_amount INTEGER DEFAULT 0,
    deadline TEXT DEFAULT '',
    memo TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS barcode_master (
    jan_code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    unit_price INTEGER DEFAULT 0,
    tax_mode TEXT DEFAULT 'inc',
    category TEXT DEFAULT 'その他',
    storage TEXT DEFAULT '冷蔵',
    shelf_days INTEGER,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS recurring_expenses (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    title TEXT NOT NULL,
    store TEXT NOT NULL,
    amount INTEGER NOT NULL,
    day_of_month INTEGER NOT NULL,
    payer TEXT DEFAULT '自分',
    payment_method TEXT DEFAULT 'クレジットカード',
    category TEXT DEFAULT '固定費・サブスク',
    active INTEGER DEFAULT 1,
    last_posted_ym TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS recurring_incomes (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    title TEXT NOT NULL,
    category TEXT DEFAULT '給与・バイト',
    amount INTEGER NOT NULL,
    day_of_month INTEGER NOT NULL,
    receiver TEXT DEFAULT '自分',
    memo TEXT DEFAULT '',
    active INTEGER DEFAULT 1,
    last_posted_ym TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    subscription_json TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    ip TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_settings (
    user_id TEXT PRIMARY KEY,
    settings_json TEXT DEFAULT '{}',
    value_json TEXT DEFAULT '{}',
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS user_profiles (
    user_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_items_receipt ON items(receipt_id);
  CREATE INDEX IF NOT EXISTS idx_items_expiry ON items(expiry_date);
  CREATE INDEX IF NOT EXISTS idx_incomes_date ON incomes(date);
`);

function ensureColumns(table, cols) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [col, def] of cols) {
    if (!existing.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    }
  }
}

ensureColumns('receipts', [
  ['user_id', "TEXT DEFAULT 'default'"],
  ['payer', "TEXT DEFAULT '自分'"],
  ['payment_method', "TEXT DEFAULT '現金'"],
  ['overall_discount', 'INTEGER DEFAULT 0'],
  ['overall_discount_reason', "TEXT DEFAULT ''"],
  ['tax_type', "TEXT DEFAULT '内税'"],
  ['tax8_base', 'INTEGER'],
  ['tax8_amount', 'INTEGER'],
  ['tax10_base', 'INTEGER'],
  ['tax10_amount', 'INTEGER'],
  ['is_draft', 'INTEGER DEFAULT 0']
]);

ensureColumns('items', [
  ['jan_code', "TEXT DEFAULT ''"],
  ['remaining_qty', 'INTEGER'],
  ['split_mode', "TEXT DEFAULT 'equal'"],
  ['split_payer', "TEXT DEFAULT ''"],
  ['split_amount', 'INTEGER']
]);
db.exec('UPDATE items SET remaining_qty = qty WHERE remaining_qty IS NULL');

ensureColumns('shopping_list', [
  ['user_id', "TEXT DEFAULT 'default'"],
  ['jan_code', "TEXT DEFAULT ''"],
  ['note', "TEXT DEFAULT ''"]
]);
ensureColumns('incomes', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('stock_items', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('savings_goals', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('recurring_expenses', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('recurring_incomes', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('push_subscriptions', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('user_settings', [
  ['settings_json', "TEXT DEFAULT '{}'"],
  ['value_json', "TEXT DEFAULT '{}'"]
]);

// 旧カラム settings_json と value_json の同期マイグレーション
try {
  db.exec(`
    UPDATE user_settings
    SET value_json = settings_json
    WHERE (value_json IS NULL OR value_json = '' OR value_json = '{}')
      AND settings_json IS NOT NULL AND settings_json != '' AND settings_json != '{}'
  `);
  db.exec(`
    UPDATE user_settings
    SET settings_json = value_json
    WHERE (settings_json IS NULL OR settings_json = '' OR settings_json = '{}')
      AND value_json IS NOT NULL AND value_json != '' AND value_json != '{}'
  `);
} catch (err) {
  console.warn('[Migration Warning]', err.message);
}

['receipts', 'incomes', 'shopping_list', 'stock_items', 'savings_goals', 'recurring_expenses', 'recurring_incomes'].forEach((tbl) => {
  db.exec(`UPDATE ${tbl} SET user_id = 'default' WHERE user_id IS NULL OR user_id = ''`);
});

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_receipts_user ON receipts(user_id);
  CREATE INDEX IF NOT EXISTS idx_incomes_user ON incomes(user_id);
  CREATE INDEX IF NOT EXISTS idx_shopping_user ON shopping_list(user_id);
  CREATE INDEX IF NOT EXISTS idx_stocks_user ON stock_items(user_id);
  CREATE INDEX IF NOT EXISTS idx_goals_user ON savings_goals(user_id);
  CREATE INDEX IF NOT EXISTS idx_recurring_user ON recurring_expenses(user_id);
  CREATE INDEX IF NOT EXISTS idx_recurring_inc_user ON recurring_incomes(user_id);
`);

// --- 日時・IP・監査ログ・ブルートフォース対策 ---
function getNowJSTStr() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function getTodayJST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = typeof forwarded === 'string' && forwarded.length > 0
    ? forwarded.split(',')[0].trim()
    : (req.socket?.remoteAddress || 'unknown');
  return raw.replace(/^::ffff:/, '');
}

function writeAuditLog(req, action, detail = '') {
  try {
    const ip = req ? getClientIp(req) : 'system';
    db.prepare('INSERT INTO audit_logs (timestamp, ip, action, detail) VALUES (?, ?, ?, ?)')
      .run(getNowJSTStr(), ip, String(action), String(detail || '').slice(0, 300));
    db.prepare('DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT 500)').run();
  } catch (err) {
    console.error('[AuditLog Error]', err.message);
  }
}

const loginAttemptMap = new Map();

function checkLoginLock(req, scope) {
  const key = `${scope}:${getClientIp(req)}`;
  const rec = loginAttemptMap.get(key);
  if (!rec) return { locked: false, remainSec: 0 };
  if (rec.lockUntil && Date.now() < rec.lockUntil) {
    return { locked: true, remainSec: Math.ceil((rec.lockUntil - Date.now()) / 1000) };
  }
  if (rec.lockUntil && Date.now() >= rec.lockUntil) {
    loginAttemptMap.delete(key);
  }
  return { locked: false, remainSec: 0 };
}

function recordLoginFailure(req, scope) {
  const key = `${scope}:${getClientIp(req)}`;
  const cur = loginAttemptMap.get(key) || { count: 0, lockUntil: 0 };
  cur.count += 1;
  if (cur.count >= MAX_LOGIN_ATTEMPTS) {
    cur.lockUntil = Date.now() + LOCK_DURATION_MS;
    loginAttemptMap.set(key, cur);
    writeAuditLog(req, `${scope.toUpperCase()}_LOCKED`, `${MAX_LOGIN_ATTEMPTS}回連続失敗により5分間ロック`);
    return { lockedNow: true, remainingAttempts: 0, lockSec: Math.ceil(LOCK_DURATION_MS / 1000) };
  }
  loginAttemptMap.set(key, cur);
  return { lockedNow: false, remainingAttempts: MAX_LOGIN_ATTEMPTS - cur.count, lockSec: 0 };
}

function clearLoginFailure(req, scope) {
  const key = `${scope}:${getClientIp(req)}`;
  loginAttemptMap.delete(key);
}

// --- アプリ設定管理（全体設定 ＆ ユーザー別個別設定） ---
const DEFAULT_USER_PREFS = {
  payers: ['自分'],
  defaultPayer: '自分',
  categories: [
    '生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍',
    '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', '固定費・サブスク', 'その他'
  ],
  categoryBudgets: {},
  incomeCategories: ['給与・バイト', '仕送り・お小遣い', '臨時収入・ボーナス', 'ポイント還元・キャッシュバック', 'フリマ・売却益', 'その他'],
  paymentMethods: ['現金', 'クレジットカード', 'PayPay・QR決済', '電子マネー・交通系IC', 'デビットカード', 'ポイント・商品券', '口座振替', 'その他'],
  paymentSchedules: {
    'クレジットカード': { enabled: true, closingDay: 31, payMonthOffset: 1, payDay: 27 }
  },
  quickPresets: [
    { id: 'qp_1', label: '☕ コーヒー', store: 'コンビニ', name: 'コーヒー', amount: 150, category: '飲料・酒', paymentMethod: 'PayPay・QR決済' },
    { id: 'qp_2', label: '🍵 自販機飲料', store: '自販機', name: 'ペットボトル飲料', amount: 160, category: '飲料・酒', paymentMethod: '電子マネー・交通系IC' },
    { id: 'qp_3', label: '🍱 ランチ', store: 'コンビニ・外食', name: '昼食代', amount: 650, category: '加工食品・冷凍', paymentMethod: 'PayPay・QR決済' }
  ],
  shoppingTemplates: [
    { id: 'tpl_1', title: '🥛 毎週の定番セット', items: [{ name: '牛乳 1L', qty: 1 }, { name: '卵 10個パック', qty: 1 }, { name: '食パン 6枚切り', qty: 1 }] },
    { id: 'tpl_2', title: '🍛 カレー材料セット', items: [{ name: 'カレールウ', qty: 1 }, { name: '鶏むね肉 500g', qty: 1 }, { name: '玉ねぎ', qty: 2 }, { name: 'にんじん', qty: 1 }] }
  ],
  storeSales: [
    { id: 'sale_1', store: 'イオン', type: 'dom', values: [20, 30], label: 'お客様感謝デー 5%OFF' }
  ],
  storages: ['冷蔵', '冷凍', '常温'],
  defaultPayment: '現金',
  defaultTaxType: '内税',
  expiryWarnDays: 3,
  monthlyBudget: 50000,
  enableExpiryNotify: true,
  autoUpdateBarcodeOnSave: true
};

const DEFAULT_SETTINGS = {
  requireAppAuth: true,
  adminUsername: ENV_ADMIN_USERNAME,
  adminPassword: ENV_ADMIN_PASSWORD,
  users: [
    { id: 'default', name: 'メインユーザー', password: ENV_APP_PASSWORD }
  ],
  ...DEFAULT_USER_PREFS,
  ocrEngine: 'transformers',
  ocrMaxSide: Number(process.env.OCR_MAX_IMAGE_SIDE || 1260),
  ocrAutoRun: true,
  discordWebhook: (process.env.DISCORD_WEBHOOK_URL || '').trim(),
  notifyDays: Number(process.env.NOTIFY_DAYS ?? 3),
  notifyShopping: false,
  vapidPublicKey: '',
  vapidPrivateKey: ''
};

function getAppSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const stored = {};
  for (const r of rows) {
    try {
      stored[r.key] = JSON.parse(r.value);
    } catch {
      stored[r.key] = r.value;
    }
  }
  return { ...DEFAULT_SETTINGS, ...stored };
}

function getUsersList() {
  const s = getAppSettings();
  const baseList = Array.isArray(s.users) && s.users.length > 0
    ? s.users.map((u, idx) => ({
        id: String(u.id || '').trim() || (idx === 0 ? 'default' : `u_${idx}`),
        name: String(u.name || '').trim() || `ユーザー${idx + 1}`,
        password: String(u.password || '').trim()
      }))
    : [{ id: 'default', name: 'メインユーザー', password: ENV_APP_PASSWORD }];

  const profileRows = db.prepare('SELECT user_id, display_name, password_hash FROM user_profiles').all();
  const profileMap = new Map(profileRows.map((p) => [p.user_id, p]));

  return baseList.map((u) => {
    const prof = profileMap.get(u.id);
    return {
      id: u.id,
      name: prof && prof.display_name ? prof.display_name : u.name,
      password: prof && prof.password_hash ? prof.password_hash : (u.password || ENV_APP_PASSWORD)
    };
  });
}

function upsertUserProfiles(users) {
  const stmt = db.prepare(`
    INSERT INTO user_profiles (user_id, display_name, password_hash, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      display_name = excluded.display_name,
      password_hash = excluded.password_hash,
      updated_at = CURRENT_TIMESTAMP
  `);
  const tx = db.transaction((list) => {
    for (const u of list) {
      stmt.run(u.id, u.name, u.password);
    }
  });
  tx(users);
}

function findUserByAccountName(accountInput) {
  const target = String(accountInput || '').trim().toLowerCase();
  if (!target) return null;
  const users = getUsersList();
  return users.find(
    (u) => u.name.toLowerCase() === target || u.id.toLowerCase() === target
  ) || null;
}

function sanitizeUserPrefsPayload(body, basePrefs) {
  const out = {};
  if (Array.isArray(body.payers) && body.payers.length > 0) out.payers = body.payers;
  if (typeof body.defaultPayer === 'string') out.defaultPayer = body.defaultPayer;
  if (Array.isArray(body.categories) && body.categories.length > 0) out.categories = body.categories;

  if (body.categoryBudgets && typeof body.categoryBudgets === 'object' && !Array.isArray(body.categoryBudgets)) {
    const cleanBudgets = {};
    for (const [cat, amt] of Object.entries(body.categoryBudgets)) {
      const num = Math.max(0, Math.round(Number(amt) || 0));
      if (num > 0) cleanBudgets[cat] = num;
    }
    out.categoryBudgets = cleanBudgets;
  }

  if (Array.isArray(body.incomeCategories) && body.incomeCategories.length > 0) out.incomeCategories = body.incomeCategories;
  if (Array.isArray(body.paymentMethods) && body.paymentMethods.length > 0) out.paymentMethods = body.paymentMethods;

  if (body.paymentSchedules && typeof body.paymentSchedules === 'object' && !Array.isArray(body.paymentSchedules)) {
    const cleaned = {};
    for (const [method, rule] of Object.entries(body.paymentSchedules)) {
      if (!rule || typeof rule !== 'object') continue;
      cleaned[method] = {
        enabled: Boolean(rule.enabled),
        closingDay: Math.min(31, Math.max(1, Math.round(Number(rule.closingDay)) || 31)),
        payMonthOffset: Math.min(2, Math.max(0, Math.round(Number(rule.payMonthOffset ?? 1)))),
        payDay: Math.min(31, Math.max(1, Math.round(Number(rule.payDay)) || 27))
      };
    }
    out.paymentSchedules = cleaned;
  }

  if (Array.isArray(body.quickPresets)) {
    out.quickPresets = body.quickPresets.map((p, idx) => ({
      id: p.id || `qp_${Date.now()}_${idx}`,
      label: String(p.label || p.name || '定型支出').trim(),
      store: String(p.store || 'コンビニ').trim(),
      name: String(p.name || p.label || '定型支出').trim(),
      amount: Math.max(1, Math.round(Number(p.amount) || 0)),
      category: String(p.category || 'その他'),
      paymentMethod: String(p.paymentMethod || '現金')
    }));
  }

  if (Array.isArray(body.shoppingTemplates)) {
    out.shoppingTemplates = body.shoppingTemplates.map((t, idx) => ({
      id: t.id || `tpl_${Date.now()}_${idx}`,
      title: String(t.title || '定例セット').trim(),
      items: Array.isArray(t.items)
        ? t.items.map((it) => ({ name: String(it.name || '').trim(), qty: Math.max(1, Number(it.qty) || 1) })).filter((it) => it.name)
        : []
    }));
  }

  if (Array.isArray(body.storeSales)) {
    out.storeSales = body.storeSales.map((s, idx) => ({
      id: s.id || `sale_${Date.now()}_${idx}`,
      store: String(s.store || '').trim(),
      type: s.type === 'dow' ? 'dow' : 'dom',
      values: Array.isArray(s.values) ? s.values.map(Number) : [],
      label: String(s.label || '特売日').trim()
    })).filter((s) => s.store);
  }

  if (Array.isArray(body.storages) && body.storages.length > 0) out.storages = body.storages;
  if (typeof body.defaultPayment === 'string') out.defaultPayment = body.defaultPayment;
  if (typeof body.defaultTaxType === 'string' && (body.defaultTaxType === '内税' || body.defaultTaxType === '外税')) out.defaultTaxType = body.defaultTaxType;
  if (body.expiryWarnDays !== undefined) out.expiryWarnDays = Math.max(0, Number(body.expiryWarnDays) || 3);
  if (body.monthlyBudget !== undefined) out.monthlyBudget = Math.max(0, Math.round(Number(body.monthlyBudget) || 0));
  if (typeof body.enableExpiryNotify === 'boolean') out.enableExpiryNotify = body.enableExpiryNotify;
  if (typeof body.autoUpdateBarcodeOnSave === 'boolean') out.autoUpdateBarcodeOnSave = body.autoUpdateBarcodeOnSave;

  return basePrefs ? { ...basePrefs, ...out } : out;
}

function getUserSettings(userId = 'default') {
  const globalS = getAppSettings();
  const basePrefs = {};
  for (const k of Object.keys(DEFAULT_USER_PREFS)) {
    basePrefs[k] = globalS[k];
  }

  const row = db.prepare('SELECT settings_json, value_json FROM user_settings WHERE user_id = ?').get(userId);
  if (!row) return basePrefs;
  const raw = (row.value_json && row.value_json !== '{}') ? row.value_json : row.settings_json;
  if (!raw) return basePrefs;
  try {
    const parsed = JSON.parse(raw);
    return { ...basePrefs, ...parsed };
  } catch {
    return basePrefs;
  }
}

function saveUserSettings(userId, partialBody) {
  const current = getUserSettings(userId);
  const merged = sanitizeUserPrefsPayload(partialBody, current);
  const serialized = JSON.stringify(merged);
  db.prepare(`
    INSERT INTO user_settings (user_id, settings_json, value_json, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      settings_json = excluded.settings_json,
      value_json = excluded.value_json,
      updated_at = CURRENT_TIMESTAMP
  `).run(userId, serialized, serialized);
  return merged;
}

function resolveUserId(req) {
  const cookies = parseCookies(req);
  const cookieUser = (cookies.rm_user || '').toString().trim();
  const users = getUsersList();
  const baseUser = users.some((u) => u.id === cookieUser) ? cookieUser : users[0].id;

  if (!isAuthenticated(req)) {
    return users.some((u) => u.id === 'default') ? 'default' : users[0].id;
  }
  const requested = (req.query?.userId || req.body?.userId || req.headers['x-user-id'] || '').toString().trim();
  if (requested && users.some((u) => u.id === requested)) {
    if (isAdminAuthenticated(req) || requested === baseUser) {
      return requested;
    }
  }
  return baseUser;
}

function getPublicSettings(req = null) {
  const s = getAppSettings();
  const authed = req ? isAuthenticated(req) : false;
  const adminAuthed = req ? isAdminAuthenticated(req) : false;
  const currentUserId = req ? resolveUserId(req) : 'default';
  const uPrefs = getUserSettings(currentUserId);
  const allUsers = getUsersList().map(({ id, name }) => ({ id, name }));

  const visibleUsers = (authed && adminAuthed)
    ? allUsers
    : allUsers.filter((u) => u.id === currentUserId);

  return {
    users: visibleUsers.length > 0 ? visibleUsers : [allUsers[0]],
    currentUserId,
    currentUserName: (allUsers.find((u) => u.id === currentUserId) || allUsers[0]).name,
    ...uPrefs,
    ocrEngine: s.ocrEngine,
    ocrMaxSide: Number(s.ocrMaxSide) || 1260,
    ocrAutoRun: Boolean(s.ocrAutoRun)
  };
}

function saveAppSettings(partial) {
  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const tx = db.transaction((obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (k in DEFAULT_SETTINGS && v !== undefined) {
        upsert.run(k, JSON.stringify(v));
      }
    }
  });
  tx(partial);
}

// --- Web Push (VAPID) 初期化 ---
function initWebPush() {
  let s = getAppSettings();
  if (!s.vapidPublicKey || !s.vapidPrivateKey) {
    const keys = webpush.generateVAPIDKeys();
    saveAppSettings({ vapidPublicKey: keys.publicKey, vapidPrivateKey: keys.privateKey });
    s = getAppSettings();
  }
  webpush.setVapidDetails('mailto:receipt-app@localhost.local', s.vapidPublicKey, s.vapidPrivateKey);
  return s.vapidPublicKey;
}
const VAPID_PUBLIC_KEY = initWebPush();

async function sendWebPushToAll(payloadObj) {
  const rows = db.prepare('SELECT endpoint, subscription_json FROM push_subscriptions').all();
  if (rows.length === 0) return 0;
  const body = JSON.stringify(payloadObj);
  let sent = 0;

  for (const row of rows) {
    try {
      const sub = JSON.parse(row.subscription_json);
      await webpush.sendNotification(sub, body);
      sent++;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(row.endpoint);
      }
    }
  }
  return sent;
}

// --- SSE（ユーザー別リアルタイム同期） ---
const sseClients = new Set();

function broadcastUpdate(type = 'all', targetUserId = null) {
  const payload = `data: ${JSON.stringify({ type, userId: targetUserId, ts: Date.now() })}\n\n`;
  for (const client of sseClients) {
    if (type === 'settings' || !targetUserId || client.userId === targetUserId) {
      client.res.write(payload);
    }
  }
}

// --- 認証・トークン管理（アカウント完全独立） ---
function getAppAuthToken(userId, userPassword) {
  return crypto.createHash('sha256').update(`receipt-app:${userId}:${String(userPassword)}`).digest('hex');
}

function getAdminToken() {
  const s = getAppSettings();
  const adminUser = String(s.adminUsername || ENV_ADMIN_USERNAME);
  const pw = String(s.adminPassword || ENV_ADMIN_PASSWORD);
  return crypto.createHash('sha256').update(`receipt-admin:${adminUser}:${pw}`).digest('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const map = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return map;
}

function isAuthenticated(req) {
  const s = getAppSettings();
  if (!s.requireAppAuth) return true;
  const cookies = parseCookies(req);
  if (!cookies.rm_auth || !cookies.rm_user) return false;
  const userId = String(cookies.rm_user).trim();
  const user = getUsersList().find((u) => u.id === userId);
  if (!user || !user.password) return false;
  return cookies.rm_auth === getAppAuthToken(user.id, user.password);
}

function isAdminAuthenticated(req) {
  if (!isAuthenticated(req)) return false;
  return parseCookies(req).rm_admin === getAdminToken();
}

function requireAuth(req, res, next) {
  if (isAuthenticated(req)) return next();
  res.status(401).json({ error: 'ログイン認証が必要です' });
}

function requireAdmin(req, res, next) {
  if (isAdminAuthenticated(req)) return next();
  res.status(403).json({ error: '管理画面パスワードの認証が必要です' });
}

// --- Multer（画像アップロード） ---
const multerStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic'].includes(ext) ? ext : '.jpg';
    cb(null, `rcpt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${safeExt}`);
  }
});
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('画像ファイルのみアップロードできます'));
  }
});

// --- ミドルウェア ---
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', requireAuth, express.static(UPLOAD_DIR));

// --- 認証 API ---
app.get('/api/auth/status', (req, res) => {
  const s = getAppSettings();
  const users = getUsersList();
  const cookies = parseCookies(req);
  const currentUser = users.find((u) => u.id === (cookies.rm_user || 'default')) || users[0];
  res.json({
    authRequired: Boolean(s.requireAppAuth),
    authenticated: isAuthenticated(req),
    isAdmin: isAdminAuthenticated(req),
    userId: currentUser.id,
    userName: currentUser.name,
    adminUsername: String(s.adminUsername || ENV_ADMIN_USERNAME)
  });
});

app.post('/api/auth/login', (req, res) => {
  const lock = checkLoginLock(req, 'app');
  if (lock.locked) {
    return res.status(429).json({
      error: `試行回数上限に達しました。あと ${lock.remainSec} 秒待ってから再試行してください。`
    });
  }

  const { username, accountName, password } = req.body || {};
  const inputName = String(username ?? accountName ?? '').trim();
  const inputPw = String(password || '');

  if (!inputName || !inputPw) {
    return res.status(400).json({ error: 'アカウント名とパスワードを入力してください' });
  }

  const matchedUser = findUserByAccountName(inputName);
  if (matchedUser && matchedUser.password && inputPw === matchedUser.password) {
    clearLoginFailure(req, 'app');
    writeAuditLog(req, 'LOGIN_SUCCESS', `アカウント「${matchedUser.name}」(${matchedUser.id}) ログイン成功`);
    res.setHeader('Set-Cookie', [
      `rm_auth=${getAppAuthToken(matchedUser.id, matchedUser.password)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
      `rm_user=${encodeURIComponent(matchedUser.id)}; SameSite=Lax; Path=/; Max-Age=2592000`
    ]);
    return res.json({ ok: true, userId: matchedUser.id, userName: matchedUser.name });
  }

  const fail = recordLoginFailure(req, 'app');
  if (fail.lockedNow) {
    return res.status(429).json({
      error: `パスワードを${MAX_LOGIN_ATTEMPTS}回連続で間違えたため、5分間ロックされました。`
    });
  }
  writeAuditLog(req, 'LOGIN_FAIL', `アカウント「${inputName}」ログイン失敗（残り試行回数: ${fail.remainingAttempts}）`);
  res.status(401).json({
    error: `アカウント名またはパスワードが正しくありません（残り ${fail.remainingAttempts} 回）`
  });
});

app.post('/api/auth/logout', (req, res) => {
  writeAuditLog(req, 'LOGOUT', 'ログアウト実行');
  res.setHeader('Set-Cookie', [
    'rm_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    'rm_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    'rm_user=; SameSite=Lax; Path=/; Max-Age=0'
  ]);
  res.json({ ok: true });
});

app.post('/api/admin/login', (req, res) => {
  const lock = checkLoginLock(req, 'admin');
  if (lock.locked) {
    return res.status(429).json({
      error: `管理ログインがロックされています。あと ${lock.remainSec} 秒お待ちください。`
    });
  }

  const s = getAppSettings();
  const { username, accountName, password } = req.body || {};
  const inputAdminUser = String(username ?? accountName ?? '').trim();
  const inputPw = String(password || '');

  const expectedAdminUser = String(s.adminUsername || ENV_ADMIN_USERNAME).trim();
  const currentPw = String(s.adminPassword || ENV_ADMIN_PASSWORD);
  const users = getUsersList();
  const matchedUser = findUserByAccountName(inputAdminUser);

  const isAdminUserValid = Boolean(inputAdminUser) && (
    inputAdminUser.toLowerCase() === expectedAdminUser.toLowerCase() ||
    inputAdminUser.toLowerCase() === 'admin' ||
    Boolean(matchedUser)
  );

  if (isAdminUserValid && inputPw === currentPw) {
    clearLoginFailure(req, 'admin');
    const cookies = parseCookies(req);
    const sessionUser = users.find((u) => u.id === (cookies.rm_user || 'default'));
    const targetUser = matchedUser || sessionUser || users[0];
    writeAuditLog(req, 'ADMIN_LOGIN', `管理者「${inputAdminUser}」ログイン成功（表示ユーザー: ${targetUser.name}）`);

    const respCookies = [
      `rm_admin=${getAdminToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`,
      `rm_user=${encodeURIComponent(targetUser.id)}; SameSite=Lax; Path=/; Max-Age=2592000`
    ];
    if (s.requireAppAuth) {
      respCookies.push(`rm_auth=${getAppAuthToken(targetUser.id, targetUser.password)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
    }
    res.setHeader('Set-Cookie', respCookies);
    return res.json({ ok: true, userId: targetUser.id, userName: targetUser.name });
  }

  const fail = recordLoginFailure(req, 'admin');
  if (fail.lockedNow) {
    return res.status(429).json({
      error: `管理者認証を${MAX_LOGIN_ATTEMPTS}回連続で間違えたため、5分間ロックされました。`
    });
  }
  writeAuditLog(req, 'ADMIN_LOGIN_FAIL', `管理者「${inputAdminUser}」ログイン失敗（残り試行回数: ${fail.remainingAttempts}）`);
  res.status(401).json({
    error: `管理者ユーザー名またはパスワードが正しくありません（残り ${fail.remainingAttempts} 回）`
  });
});

app.post('/api/admin/logout', (req, res) => {
  writeAuditLog(req, 'ADMIN_LOGOUT', '管理画面をロック');
  res.setHeader('Set-Cookie', 'rm_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// --- 監査ログ API ---
app.get('/api/admin/audit-logs', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, timestamp, ip, action, detail FROM audit_logs ORDER BY id DESC LIMIT 100').all();
  res.json(rows);
});

app.delete('/api/admin/audit-logs', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM audit_logs').run();
  writeAuditLog(req, 'AUDIT_LOG_CLEAR', '監査ログを初期化しました');
  res.json({ ok: true });
});

// --- Web Push 購読・解除・テスト API ---
app.get('/api/push/vapid-public-key', requireAuth, (req, res) => {
  res.json({ publicKey: VAPID_PUBLIC_KEY });
});

app.post('/api/push/subscribe', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const sub = req.body;
  if (!sub || !sub.endpoint) return res.status(400).json({ error: '不正な購読データです' });
  db.prepare(`
    INSERT INTO push_subscriptions (endpoint, user_id, subscription_json)
    VALUES (?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, subscription_json = excluded.subscription_json
  `).run(sub.endpoint, userId, JSON.stringify(sub));
  res.json({ ok: true });
});

app.post('/api/push/unsubscribe', requireAuth, (req, res) => {
  const { endpoint } = req.body || {};
  if (!endpoint || typeof endpoint !== 'string') {
    return res.status(400).json({ error: '解除対象のエンドポイントがありません' });
  }
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint.trim());
  res.json({ ok: true });
});

app.post('/api/push/test', requireAuth, async (req, res) => {
  const userId = resolveUserId(req);
  const count = await sendWebPushToAll({
    title: 'テストPush通知（レシート＆賞味期限）',
    body: `ユーザー(${userId}) 宛てのテスト通知です。`,
    url: '/'
  });
  res.json({ ok: true, sent: count });
});

// --- 設定 API（全体 ＆ ユーザー個別） ---
app.get('/api/settings', requireAuth, (req, res) => {
  res.json(getPublicSettings(req));
});

app.post('/api/user-settings', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const body = req.body || {};
  saveUserSettings(userId, body);
  writeAuditLog(req, 'USER_SETTINGS_UPDATE', `[${userId}] 個別ユーザー設定を更新`);
  broadcastUpdate('settings', userId);
  res.json({ ok: true });
});

function getStorageStats() {
  const usedPaths = new Set(
    db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path))
  );
  const uploadFiles = fs.readdirSync(UPLOAD_DIR);
  let totalUploadBytes = 0, unusedCount = 0, unusedBytes = 0;

  for (const f of uploadFiles) {
    const stat = fs.statSync(path.join(UPLOAD_DIR, f));
    totalUploadBytes += stat.size;
    if (!usedPaths.has(f)) { unusedCount++; unusedBytes += stat.size; }
  }

  const dbSizeKB = fs.existsSync(DB_PATH) ? Math.round(fs.statSync(DB_PATH).size / 1024) : 0;
  const receiptCount = db.prepare('SELECT COUNT(*) AS c FROM receipts').get().c;
  const incomeCount = db.prepare('SELECT COUNT(*) AS c FROM incomes').get().c;
  const itemCount = db.prepare('SELECT COUNT(*) AS c FROM items').get().c;
  const barcodeCount = db.prepare('SELECT COUNT(*) AS c FROM barcode_master').get().c;
  const pushCount = db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get().c;
  const stores = db.prepare('SELECT store, COUNT(*) AS count FROM receipts GROUP BY store ORDER BY count DESC').all();
  const itemNames = db.prepare('SELECT name, COUNT(*) AS count FROM items GROUP BY name ORDER BY count DESC').all();

  return {
    dbSizeKB, receiptCount, incomeCount, itemCount, barcodeCount, pushCount,
    uploadCount: uploadFiles.length,
    uploadSizeMB: (totalUploadBytes / (1024 * 1024)).toFixed(2),
    unusedCount,
    unusedSizeMB: (unusedBytes / (1024 * 1024)).toFixed(2),
    stores, itemNames
  };
}

app.get('/api/admin/settings', requireAdmin, (req, res) => {
  const s = getAppSettings();
  const backups = fs.readdirSync(BACKUP_DIR)
    .filter((f) => f.endsWith('.db'))
    .sort()
    .reverse()
    .map((f) => {
      const stat = fs.statSync(path.join(BACKUP_DIR, f));
      return { filename: f, sizeKB: Math.round(stat.size / 1024), mtime: stat.mtime };
    });

  res.json({
    ...getPublicSettings(req),
    users: getUsersList(),
    requireAppAuth: Boolean(s.requireAppAuth),
    adminUsername: String(s.adminUsername || ENV_ADMIN_USERNAME),
    discordWebhook: s.discordWebhook || '',
    notifyDays: Number(s.notifyDays ?? 3),
    notifyShopping: Boolean(s.notifyShopping),
    backups,
    stats: getStorageStats(),
    lanAddresses: getLanAddresses().map((ip) => `http://${ip}:${PORT}`)
  });
});

app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  const updates = {};

  if (typeof body.requireAppAuth === 'boolean') updates.requireAppAuth = body.requireAppAuth;

  if (Array.isArray(body.users) && body.users.length > 0) {
    const existingMap = new Map(getUsersList().map((u) => [u.id, u]));
    const sanitized = [];
    for (let idx = 0; idx < body.users.length; idx++) {
      const u = body.users[idx];
      const rawId = String(u.id || '').trim();
      const id = rawId || (idx === 0 ? 'default' : `u_${crypto.randomBytes(3).toString('hex')}`);
      const name = String(u.name || '').trim() || (id === 'default' ? 'メインユーザー' : `ユーザー${idx + 1}`);
      const prevUser = existingMap.get(id);
      const rawPw = String(u.password ?? '').trim();

      if (!prevUser && rawPw.length < 4) {
        return res.status(400).json({ error: `新規ユーザー「${name}」のパスワードは4文字以上で必須入力です` });
      }
      const password = rawPw.length > 0 ? rawPw : (prevUser ? prevUser.password : '');
      if (!password || password.length < 4) {
        return res.status(400).json({ error: `ユーザー「${name}」のパスワードは4文字以上にしてください` });
      }
      sanitized.push({ id, name, password });
    }
    if (!sanitized.some((u) => u.id === 'default')) {
      sanitized[0] = { ...sanitized[0], id: 'default' };
    }
    updates.users = sanitized;
    upsertUserProfiles(sanitized);
  }

  if (typeof body.adminUsername === 'string' && body.adminUsername.trim().length > 0) {
    updates.adminUsername = body.adminUsername.trim();
  }

  const globalPrefs = sanitizeUserPrefsPayload(body, null);
  Object.assign(updates, globalPrefs);

  if (body.ocrEngine === 'transformers' || body.ocrEngine === 'tesseract') updates.ocrEngine = body.ocrEngine;
  if (body.ocrMaxSide !== undefined) updates.ocrMaxSide = Math.min(2400, Math.max(480, Number(body.ocrMaxSide) || 1260));
  if (typeof body.ocrAutoRun === 'boolean') updates.ocrAutoRun = body.ocrAutoRun;
  if (typeof body.discordWebhook === 'string') updates.discordWebhook = body.discordWebhook.trim();
  if (body.notifyDays !== undefined) updates.notifyDays = Math.max(0, Number(body.notifyDays) || 3);
  if (typeof body.notifyShopping === 'boolean') updates.notifyShopping = body.notifyShopping;

  if (typeof body.newAdminPassword === 'string' && body.newAdminPassword.trim().length > 0) {
    updates.adminPassword = body.newAdminPassword.trim();
  }

  saveAppSettings(updates);

  const changedKeys = Object.keys(updates).map((k) => (k.includes('Password') ? `${k}(変更)` : k));
  writeAuditLog(req, 'SETTINGS_UPDATE', `設定変更: ${changedKeys.join(', ')}`);

  if (updates.adminPassword || updates.adminUsername) {
    res.setHeader('Set-Cookie', `rm_admin=${getAdminToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`);
  }

  broadcastUpdate('settings');
  res.json({ ok: true });
});

app.post('/api/admin/merge-stores', requireAdmin, (req, res) => {
  const { fromStore, toStore } = req.body || {};
  if (!fromStore || !toStore || fromStore.trim() === toStore.trim()) {
    return res.status(400).json({ error: '統合元と統合先の店舗名を正しく指定してください' });
  }
  const info = db.prepare('UPDATE receipts SET store = ? WHERE store = ?').run(toStore.trim(), fromStore.trim());
  writeAuditLog(req, 'STORE_MERGE', `「${fromStore}」→「${toStore}」(${info.changes}件)`);
  broadcastUpdate('receipts');
  res.json({ ok: true, updated: info.changes });
});

app.post('/api/admin/merge-items', requireAdmin, (req, res) => {
  const { fromName, toName } = req.body || {};
  if (!fromName || !toName || fromName.trim() === toName.trim()) {
    return res.status(400).json({ error: '統合元と統合先の商品名を正しく指定してください' });
  }
  const info = db.prepare('UPDATE items SET name = ? WHERE name = ?').run(toName.trim(), fromName.trim());
  db.prepare('UPDATE shopping_list SET name = ? WHERE name = ?').run(toName.trim(), fromName.trim());
  db.prepare('UPDATE barcode_master SET name = ? WHERE name = ?').run(toName.trim(), fromName.trim());
  db.prepare('UPDATE stock_items SET name = ? WHERE name = ?').run(toName.trim(), fromName.trim());
  writeAuditLog(req, 'ITEM_MERGE', `「${fromName}」→「${toName}」(${info.changes}件)`);
  broadcastUpdate('all');
  res.json({ ok: true, updated: info.changes });
});

app.post('/api/admin/cleanup-images', requireAdmin, (req, res) => {
  const usedPaths = new Set(
    db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path))
  );
  const uploadFiles = fs.readdirSync(UPLOAD_DIR);
  let deleted = 0;
  for (const f of uploadFiles) {
    if (!usedPaths.has(f)) { fs.unlinkSync(path.join(UPLOAD_DIR, f)); deleted++; }
  }
  writeAuditLog(req, 'IMAGE_CLEANUP', `未使用画像 ${deleted}件を削除`);
  res.json({ ok: true, deleted });
});

// --- 日用品・常備品ストック在庫 API（ユーザー別） ---
app.get('/api/stocks', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare(`
    SELECT * FROM stock_items
    WHERE user_id = ?
    ORDER BY CASE level WHEN 'empty' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, updated_at DESC
  `).all(userId);
  res.json(rows);
});

app.post('/api/stocks', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { name, category = '日用品', storage = '常温', level = 'full', note = '' } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: '商品名を入力してください' });
  const validLevel = ['full', 'low', 'empty'].includes(level) ? level : 'full';
  const id = `stk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare(`
    INSERT INTO stock_items (id, user_id, name, category, storage, level, note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
  `).run(id, userId, name.trim(), category, storage, validLevel, String(note || '').trim());
  broadcastUpdate('stocks', userId);
  res.status(201).json({ id });
});

app.patch('/api/stocks/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { level, note } = req.body || {};
  if (level && ['full', 'low', 'empty'].includes(level)) {
    db.prepare('UPDATE stock_items SET level = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(level, req.params.id, userId);
  }
  if (note !== undefined) {
    db.prepare('UPDATE stock_items SET note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(String(note).trim(), req.params.id, userId);
  }
  broadcastUpdate('stocks', userId);
  res.json({ ok: true });
});

app.delete('/api/stocks/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM stock_items WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('stocks', userId);
  res.json({ ok: true });
});

// --- 貯金目標（ウィッシュリスト・積立ゴール） API（ユーザー別） ---
app.get('/api/goals', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM savings_goals WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  res.json(rows);
});

app.post('/api/goals', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, targetAmount, savedAmount = 0, deadline = '', memo = '' } = req.body || {};
  const tAmt = Math.round(Number(targetAmount) || 0);
  if (!title || !title.trim() || tAmt <= 0) {
    return res.status(400).json({ error: '目標名と目標金額（1円以上）を入力してください' });
  }
  const id = `goal_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare(`
    INSERT INTO savings_goals (id, user_id, title, target_amount, saved_amount, deadline, memo)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, title.trim(), tAmt, Math.max(0, Math.round(Number(savedAmount) || 0)), deadline || '', String(memo || '').trim());
  broadcastUpdate('goals', userId);
  res.status(201).json({ id });
});

app.patch('/api/goals/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { addAmount, savedAmount } = req.body || {};
  const row = db.prepare('SELECT saved_amount FROM savings_goals WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!row) return res.status(404).json({ error: '目標が見つかりません' });

  let nextSaved = Number(row.saved_amount) || 0;
  if (typeof addAmount === 'number') {
    nextSaved = Math.max(0, nextSaved + Math.round(addAmount));
  } else if (savedAmount !== undefined) {
    nextSaved = Math.max(0, Math.round(Number(savedAmount) || 0));
  }
  db.prepare('UPDATE savings_goals SET saved_amount = ? WHERE id = ? AND user_id = ?').run(nextSaved, req.params.id, userId);
  broadcastUpdate('goals', userId);
  res.json({ ok: true, savedAmount: nextSaved });
});

app.delete('/api/goals/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM savings_goals WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('goals', userId);
  res.json({ ok: true });
});

// --- 収入管理 API（ユーザー別） ---
app.get('/api/incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM incomes WHERE user_id = ? ORDER BY date DESC, created_at DESC').all(userId);
  res.json(rows);
});

app.post('/api/incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { date, title, category = '給与・バイト', amount, receiver = '自分', memo = '' } = req.body || {};
  const numAmount = Math.round(Number(amount));
  if (!date || !title || !title.trim() || !numAmount || numAmount <= 0) {
    return res.status(400).json({ error: '日付・項目名・金額（1円以上）を正しく入力してください' });
  }
  const id = `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare(`
    INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, userId, date, title.trim(), category, numAmount, receiver || '自分', String(memo || '').trim());
  writeAuditLog(req, 'INCOME_CREATE', `[${userId}] ${date} ${title.trim()} +¥${numAmount}`);
  broadcastUpdate('incomes', userId);
  res.status(201).json({ id });
});

app.put('/api/incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { id } = req.params;
  const { date, title, category = '給与・バイト', amount, receiver = '自分', memo = '' } = req.body || {};
  const numAmount = Math.round(Number(amount));
  if (!date || !title || !title.trim() || !numAmount || numAmount <= 0) {
    return res.status(400).json({ error: '入力内容が不正です' });
  }
  const info = db.prepare(`
    UPDATE incomes SET date = ?, title = ?, category = ?, amount = ?, receiver = ?, memo = ?
    WHERE id = ? AND user_id = ?
  `).run(date, title.trim(), category, numAmount, receiver || '自分', String(memo || '').trim(), id, userId);
  if (info.changes === 0) return res.status(404).json({ error: '対象の収入記録が見つかりません' });
  broadcastUpdate('incomes', userId);
  res.json({ ok: true });
});

app.delete('/api/incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const existing = db.prepare('SELECT date, title, amount FROM incomes WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  db.prepare('DELETE FROM incomes WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  if (existing) writeAuditLog(req, 'INCOME_DELETE', `[${userId}] ${existing.date} ${existing.title} ¥${existing.amount}`);
  broadcastUpdate('incomes', userId);
  res.json({ ok: true });
});

// --- JANバーコードマスタ API ---
app.get('/api/barcodes', requireAuth, (req, res) => {
  const rows = db.prepare('SELECT * FROM barcode_master ORDER BY updated_at DESC').all();
  res.json(rows);
});

app.get('/api/barcodes/:code', requireAuth, (req, res) => {
  const code = String(req.params.code || '').trim();
  const row = db.prepare('SELECT * FROM barcode_master WHERE jan_code = ?').get(code);
  if (!row) return res.json({ found: false, janCode: code });
  res.json({
    found: true,
    janCode: row.jan_code,
    name: row.name,
    unitPrice: row.unit_price,
    taxMode: row.tax_mode,
    category: row.category,
    storage: row.storage,
    shelfDays: row.shelf_days
  });
});

app.delete('/api/barcodes/:code', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM barcode_master WHERE jan_code = ?').run(req.params.code);
  broadcastUpdate('barcodes');
  res.json({ ok: true });
});

// --- 固定費（定期支出）API ＆ 自動計上（ユーザー別） ---
app.get('/api/recurring', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM recurring_expenses WHERE user_id = ? ORDER BY day_of_month ASC').all(userId);
  res.json(rows.map((r) => ({ ...r, active: Boolean(r.active) })));
});

app.post('/api/recurring', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, store, amount, dayOfMonth = 1, payer = '自分', paymentMethod = 'クレジットカード', category = '固定費・サブスク' } = req.body || {};
  if (!title || !amount) return res.status(400).json({ error: '項目名と金額は必須です' });
  const id = `rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const dom = Math.min(31, Math.max(1, Math.round(Number(dayOfMonth)) || 1));
  db.prepare(`
    INSERT INTO recurring_expenses (id, user_id, title, store, amount, day_of_month, payer, payment_method, category, active, last_posted_ym)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '')
  `).run(id, userId, title.trim(), (store || title).trim(), Math.max(0, Math.round(Number(amount) || 0)), dom, payer, paymentMethod, category);
  writeAuditLog(req, 'RECURRING_CREATE', `[${userId}] 毎月${dom}日 ${title.trim()} ¥${Math.round(Number(amount) || 0)}`);
  broadcastUpdate('recurring', userId);
  res.status(201).json({ id });
});

app.patch('/api/recurring/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { active } = req.body || {};
  if (typeof active === 'boolean') {
    db.prepare('UPDATE recurring_expenses SET active = ? WHERE id = ? AND user_id = ?').run(active ? 1 : 0, req.params.id, userId);
    broadcastUpdate('recurring', userId);
  }
  res.json({ ok: true });
});

app.delete('/api/recurring/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM recurring_expenses WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('recurring', userId);
  res.json({ ok: true });
});

function processRecurringExpenses(forceNow = false, targetUserId = null) {
  const today = getTodayJST();
  const ym = today.slice(0, 7);
  const [yNum, mNum] = ym.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
  const currentDay = Number(today.slice(8, 10));

  const rules = targetUserId
    ? db.prepare('SELECT * FROM recurring_expenses WHERE active = 1 AND user_id = ?').all(targetUserId)
    : db.prepare('SELECT * FROM recurring_expenses WHERE active = 1').all();
  let postedCount = 0;

  for (const r of rules) {
    if (r.last_posted_ym === ym) continue;

    const targetDay = Math.min(lastDayOfMonth, Math.max(1, Number(r.day_of_month) || 1));
    if (!forceNow && currentDay < targetDay) continue;

    const postDate = `${ym}-${String(targetDay).padStart(2, '0')}`;
    const receiptId = `r_auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

    insertReceiptTx({
      id: receiptId,
      userId: r.user_id || 'default',
      date: postDate,
      store: r.store || r.title,
      payer: r.payer || '自分',
      paymentMethod: r.payment_method || 'クレジットカード',
      overallDiscount: 0,
      overallDiscountReason: '',
      taxType: '内税',
      manualTotal: r.amount,
      memo: '【固定費自動計上】',
      imagePath: '',
      isDraft: false,
      items: [
        {
          name: r.title,
          unitPrice: r.amount,
          qty: 1,
          remainingQty: 0,
          taxMode: 'inc',
          discountVal: 0,
          discountType: 'yen',
          category: r.category || '固定費・サブスク',
          storage: '常温',
          expiryDate: '',
          status: 'consumed'
        }
      ]
    });

    db.prepare('UPDATE recurring_expenses SET last_posted_ym = ? WHERE id = ?').run(ym, r.id);
    postedCount++;
  }

  if (postedCount > 0) {
    broadcastUpdate('all', targetUserId);
  }
  return postedCount;
}

app.post('/api/recurring/run', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const count = processRecurringExpenses(true, userId);
  const incCount = processRecurringIncomes(true, userId);
  writeAuditLog(req, 'RECURRING_RUN', `[${userId}] 手動反映 固定費=${count}件 / 定期収入=${incCount}件`);
  res.json({ ok: true, count: count + incCount, expenseCount: count, incomeCount: incCount });
});

// --- 定期収入 API ＆ 自動計上（ユーザー別） ---
app.get('/api/recurring-incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM recurring_incomes WHERE user_id = ? ORDER BY day_of_month ASC').all(userId);
  res.json(rows.map((r) => ({ ...r, active: Boolean(r.active) })));
});

app.post('/api/recurring-incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, category = '給与・バイト', amount, dayOfMonth = 25, receiver = '自分', memo = '' } = req.body || {};
  const numAmount = Math.round(Number(amount) || 0);
  if (!title || !String(title).trim() || numAmount <= 0) {
    return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  }
  const id = `rinc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const dom = Math.min(31, Math.max(1, Math.round(Number(dayOfMonth)) || 25));
  db.prepare(`
    INSERT INTO recurring_incomes (id, user_id, title, category, amount, day_of_month, receiver, memo, active, last_posted_ym)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, '')
  `).run(id, userId, String(title).trim(), category, numAmount, dom, receiver || '自分', String(memo || '').trim());
  writeAuditLog(req, 'RECURRING_INCOME_CREATE', `[${userId}] 毎月${dom}日 ${String(title).trim()} +¥${numAmount}`);
  broadcastUpdate('recurring_incomes', userId);
  res.status(201).json({ id });
});

app.patch('/api/recurring-incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { active } = req.body || {};
  if (typeof active === 'boolean') {
    db.prepare('UPDATE recurring_incomes SET active = ? WHERE id = ? AND user_id = ?').run(active ? 1 : 0, req.params.id, userId);
    broadcastUpdate('recurring_incomes', userId);
  }
  res.json({ ok: true });
});

app.delete('/api/recurring-incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM recurring_incomes WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('recurring_incomes', userId);
  res.json({ ok: true });
});

function processRecurringIncomes(forceNow = false, targetUserId = null) {
  const today = getTodayJST();
  const ym = today.slice(0, 7);
  const [yNum, mNum] = ym.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
  const currentDay = Number(today.slice(8, 10));

  const rules = targetUserId
    ? db.prepare('SELECT * FROM recurring_incomes WHERE active = 1 AND user_id = ?').all(targetUserId)
    : db.prepare('SELECT * FROM recurring_incomes WHERE active = 1').all();
  let postedCount = 0;

  for (const r of rules) {
    if (r.last_posted_ym === ym) continue;
    const targetDay = Math.min(lastDayOfMonth, Math.max(1, Number(r.day_of_month) || 1));
    if (!forceNow && currentDay < targetDay) continue;

    const postDate = `${ym}-${String(targetDay).padStart(2, '0')}`;
    const incId = `inc_auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    db.prepare(`
      INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(incId, r.user_id || 'default', postDate, r.title, r.category || '給与・バイト', Number(r.amount) || 0, r.receiver || '自分', r.memo || '【定期収入自動計上】');

    db.prepare('UPDATE recurring_incomes SET last_posted_ym = ? WHERE id = ?').run(ym, r.id);
    postedCount++;
  }

  if (postedCount > 0) {
    broadcastUpdate('all', targetUserId);
  }
  return postedCount;
}

// --- SSE ---
app.get('/api/events', requireAuth, (req, res) => {
  const streamUserId = resolveUserId(req);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(`data: ${JSON.stringify({ type: 'connected', userId: streamUserId })}\n\n`);

  const client = { res, userId: streamUserId };
  sseClients.add(client);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(keepAlive); sseClients.delete(client); });
});

// --- DB ヘルパー ---
function toNullableInt(val) {
  if (val === '' || val === null || val === undefined || isNaN(Number(val))) return null;
  return Math.round(Number(val));
}

function getAllReceipts(userId = 'default') {
  const receiptRows = db.prepare('SELECT * FROM receipts WHERE user_id = ? ORDER BY date DESC, created_at DESC').all(userId);
  if (receiptRows.length === 0) return [];

  const itemRows = db.prepare(`
    SELECT i.* FROM items i
    INNER JOIN receipts r ON i.receipt_id = r.id
    WHERE r.user_id = ?
  `).all(userId);
  const byReceipt = new Map();

  for (const row of itemRows) {
    if (!byReceipt.has(row.receipt_id)) byReceipt.set(row.receipt_id, []);
    byReceipt.get(row.receipt_id).push({
      id: row.id,
      janCode: row.jan_code || '',
      name: row.name,
      unitPrice: row.unit_price,
      qty: row.qty,
      remainingQty: row.remaining_qty !== null && row.remaining_qty !== undefined ? row.remaining_qty : row.qty,
      taxMode: row.tax_mode,
      discountVal: row.discount_val,
      discountType: row.discount_type,
      category: row.category,
      storage: row.storage,
      expiryDate: row.expiry_date,
      status: row.status,
      splitMode: row.split_mode || 'equal',
      splitPayer: row.split_payer || '',
      splitAmount: row.split_amount === null || row.split_amount === undefined ? '' : row.split_amount
    });
  }

  return receiptRows.map((r) => ({
    id: r.id,
    userId: r.user_id || 'default',
    date: r.date,
    store: r.store,
    payer: r.payer || '自分',
    paymentMethod: r.payment_method || '現金',
    overallDiscount: Number(r.overall_discount) || 0,
    overallDiscountReason: r.overall_discount_reason || '',
    taxType: r.tax_type || '内税',
    tax8Base: r.tax8_base ?? '',
    tax8Amount: r.tax8_amount ?? '',
    tax10Base: r.tax10_base ?? '',
    tax10Amount: r.tax10_amount ?? '',
    manualTotal: r.manual_total === null ? '' : r.manual_total,
    memo: r.memo || '',
    imagePath: r.image_path || '',
    isDraft: Boolean(r.is_draft),
    items: byReceipt.get(r.id) || []
  }));
}

function learnBarcodeFromItem(buyDate, it, userId = 'default') {
  const jan = (it.janCode || '').trim();
  if (!jan || !it.name) return;
  const uPrefs = getUserSettings(userId);
  const autoUpdate = uPrefs.autoUpdateBarcodeOnSave !== false;

  let shelfDays = null;
  if (buyDate && it.expiryDate) {
    const diff = Math.round((new Date(it.expiryDate + 'T00:00:00') - new Date(buyDate + 'T00:00:00')) / 86400000);
    if (diff >= 0 && diff <= 1000) shelfDays = diff;
  }

  if (autoUpdate) {
    db.prepare(`
      INSERT INTO barcode_master (jan_code, name, unit_price, tax_mode, category, storage, shelf_days, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(jan_code) DO UPDATE SET
        name = excluded.name,
        unit_price = CASE WHEN excluded.unit_price > 0 THEN excluded.unit_price ELSE barcode_master.unit_price END,
        tax_mode = excluded.tax_mode,
        category = excluded.category,
        storage = excluded.storage,
        shelf_days = COALESCE(excluded.shelf_days, barcode_master.shelf_days),
        updated_at = CURRENT_TIMESTAMP
    `).run(jan, it.name.trim(), Number(it.unitPrice) || 0, it.taxMode || 'inc', it.category || 'その他', it.storage || '冷蔵', shelfDays);
  } else {
    db.prepare(`
      INSERT OR IGNORE INTO barcode_master (jan_code, name, unit_price, tax_mode, category, storage, shelf_days, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    `).run(jan, it.name.trim(), Number(it.unitPrice) || 0, it.taxMode || 'inc', it.category || 'その他', it.storage || '冷蔵', shelfDays);
  }
}

function replenishStockByName(itemName, userId = 'default') {
  const clean = String(itemName || '').trim();
  if (!clean) return;
  db.prepare("UPDATE stock_items SET level = 'full', updated_at = CURRENT_TIMESTAMP WHERE name = ? AND user_id = ? AND level != 'full'").run(clean, userId);
}

function saveReceiptItems(receiptId, buyDate, items, userId) {
  const stmtItem = db.prepare(`
    INSERT INTO items (id, receipt_id, jan_code, name, unit_price, qty, remaining_qty, tax_mode, discount_val, discount_type, category, storage, expiry_date, status, split_mode, split_payer, split_amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const it of items || []) {
    const itemId = it.id || `i_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const qtyNum = Math.max(1, Number(it.qty) || 1);
    const remNum = it.status === 'consumed' || it.status === 'wasted'
      ? 0
      : (it.remainingQty !== undefined && it.remainingQty !== null ? Math.max(0, Number(it.remainingQty)) : qtyNum);

    stmtItem.run(
      itemId,
      receiptId,
      (it.janCode || '').trim(),
      it.name || '',
      Number(it.unitPrice) || 0,
      qtyNum,
      remNum,
      it.taxMode || 'inc',
      Number(it.discountVal) || 0,
      it.discountType || 'yen',
      it.category || 'その他',
      it.storage || '冷蔵',
      it.expiryDate || '',
      it.status || 'active',
      ['equal', 'sole', 'fixed'].includes(it.splitMode) ? it.splitMode : 'equal',
      String(it.splitPayer || '').trim(),
      toNullableInt(it.splitAmount)
    );
    learnBarcodeFromItem(buyDate, it, userId);
    replenishStockByName(it.name, userId);
  }
}

const insertReceiptTx = db.transaction((receipt) => {
  const userId = receipt.userId || 'default';
  db.prepare(`
    INSERT INTO receipts (
      id, user_id, date, store, payer, payment_method, overall_discount, overall_discount_reason,
      tax_type, tax8_base, tax8_amount, tax10_base, tax10_amount,
      manual_total, memo, image_path, is_draft
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    receipt.id,
    userId,
    receipt.date,
    receipt.store,
    receipt.payer || '自分',
    receipt.paymentMethod || '現金',
    Math.max(0, Number(receipt.overallDiscount) || 0),
    receipt.overallDiscountReason || '',
    receipt.taxType || '内税',
    toNullableInt(receipt.tax8Base),
    toNullableInt(receipt.tax8Amount),
    toNullableInt(receipt.tax10Base),
    toNullableInt(receipt.tax10Amount),
    toNullableInt(receipt.manualTotal),
    receipt.memo || '',
    receipt.imagePath || '',
    receipt.isDraft ? 1 : 0
  );
  saveReceiptItems(receipt.id, receipt.date, receipt.items, userId);
});

const updateReceiptTx = db.transaction((id, receipt, userId = 'default') => {
  db.prepare(`
    UPDATE receipts SET
      date = ?, store = ?, payer = ?, payment_method = ?, overall_discount = ?, overall_discount_reason = ?,
      tax_type = ?, tax8_base = ?, tax8_amount = ?, tax10_base = ?, tax10_amount = ?,
      manual_total = ?, memo = ?, image_path = ?, is_draft = ?
    WHERE id = ? AND user_id = ?
  `).run(
    receipt.date,
    receipt.store,
    receipt.payer || '自分',
    receipt.paymentMethod || '現金',
    Math.max(0, Number(receipt.overallDiscount) || 0),
    receipt.overallDiscountReason || '',
    receipt.taxType || '内税',
    toNullableInt(receipt.tax8Base),
    toNullableInt(receipt.tax8Amount),
    toNullableInt(receipt.tax10Base),
    toNullableInt(receipt.tax10Amount),
    toNullableInt(receipt.manualTotal),
    receipt.memo || '',
    receipt.imagePath || '',
    receipt.isDraft ? 1 : 0,
    id,
    userId
  );
  db.prepare('DELETE FROM items WHERE receipt_id = ?').run(id);
  saveReceiptItems(id, receipt.date, receipt.items, userId);
});

function deleteImageFileIfUnused(imagePath) {
  if (!imagePath || !imagePath.startsWith('/uploads/')) return;
  const count = db.prepare('SELECT COUNT(*) AS c FROM receipts WHERE image_path = ?').get(imagePath).c;
  if (count > 0) return;
  const full = path.join(UPLOAD_DIR, path.basename(imagePath));
  if (fs.existsSync(full)) fs.unlink(full, () => {});
}

// --- 画像アップロード & OCR & AI分析 API ---
app.post('/api/upload', requireAuth, upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ファイルがありません' });
  res.json({ imagePath: `/uploads/${req.file.filename}` });
});

app.post('/api/ocr', requireAuth, async (req, res) => {
  try {
    const userId = resolveUserId(req);
    const { imagePath, engine = 'auto' } = req.body || {};
    if (!imagePath || typeof imagePath !== 'string' || !imagePath.startsWith('/uploads/')) {
      return res.status(400).json({ error: '有効な画像パスを指定してください' });
    }
    const safeName = path.basename(imagePath);
    const fullPath = path.join(UPLOAD_DIR, safeName);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ error: '対象の画像ファイルが見つかりません' });
    }

    const s = getAppSettings();
    const uPrefs = getUserSettings(userId);
    const targetEngine = engine === 'auto' ? s.ocrEngine : engine;
    const result = await recognizeReceipt(fullPath, targetEngine, {
      maxSide: Number(s.ocrMaxSide) || 1260,
      categories: uPrefs.categories,
      paymentMethods: uPrefs.paymentMethods
    });
    res.json(result);
  } catch (err) {
    console.error('[OCR Error]', err);
    res.status(500).json({ error: err.message || 'OCR解析に失敗しました' });
  }
});

app.post('/api/ai-menu', requireAuth, async (req, res) => {
  try {
    const { ingredients } = req.body || {};
    const result = await generateMenuCandidates(ingredients);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'メニュー候補の生成に失敗しました' });
  }
});

app.post('/api/ai-diagnose', requireAuth, async (req, res) => {
  try {
    const userId = resolveUserId(req);
    const { period, mode = 'month' } = req.body || {};
    const allReceipts = getAllReceipts(userId);
    const allIncomes = db.prepare('SELECT * FROM incomes WHERE user_id = ?').all(userId);
    const uPrefs = getUserSettings(userId);
    const result = await diagnoseHousehold({ period, mode, receipts: allReceipts, incomes: allIncomes, settings: uPrefs });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message || 'AI家計診断に失敗しました' });
  }
});

// --- レシート API（ユーザー別） ---
app.get('/api/receipts', requireAuth, (req, res) => {
  res.json(getAllReceipts(resolveUserId(req)));
});

app.post('/api/receipts', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const receipt = req.body;
  if (!receipt || !receipt.store || !Array.isArray(receipt.items)) {
    return res.status(400).json({ error: '入力データが不正です' });
  }
  receipt.id = receipt.id || `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  receipt.userId = userId;
  insertReceiptTx(receipt);
  broadcastUpdate('all', userId);
  res.status(201).json(receipt);
});

app.put('/api/receipts/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { id } = req.params;
  const existing = db.prepare('SELECT image_path FROM receipts WHERE id = ? AND user_id = ?').get(id, userId);
  if (!existing) return res.status(404).json({ error: 'レシートが見つかりません' });

  updateReceiptTx(id, { ...req.body, userId }, userId);
  if (existing.image_path && existing.image_path !== req.body.imagePath) {
    deleteImageFileIfUnused(existing.image_path);
  }
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

app.delete('/api/receipts/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { id } = req.params;
  const existing = db.prepare('SELECT date, store, image_path FROM receipts WHERE id = ? AND user_id = ?').get(id, userId);
  db.prepare('DELETE FROM receipts WHERE id = ? AND user_id = ?').run(id, userId);
  if (existing?.image_path) deleteImageFileIfUnused(existing.image_path);
  if (existing) writeAuditLog(req, 'RECEIPT_DELETE', `[${userId}] ${existing.date} ${existing.store}`);
  broadcastUpdate('receipts', userId);
  res.json({ ok: true });
});

app.patch('/api/receipts/:receiptId/items/:itemId', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { receiptId, itemId } = req.params;
  const { status, delta } = req.body || {};

  const ownerReceipt = db.prepare('SELECT id FROM receipts WHERE id = ? AND user_id = ?').get(receiptId, userId);
  if (!ownerReceipt) return res.status(404).json({ error: 'レシートが見つかりません' });

  const current = db.prepare('SELECT qty, remaining_qty, status FROM items WHERE id = ? AND receipt_id = ?').get(itemId, receiptId);
  if (!current) return res.status(404).json({ error: '商品が見つかりません' });

  const baseQty = Math.max(1, Number(current.qty) || 1);
  const curRem = current.remaining_qty !== null && current.remaining_qty !== undefined ? Number(current.remaining_qty) : baseQty;

  if (typeof delta === 'number' && delta !== 0) {
    const nextRem = Math.max(0, curRem + delta);
    const nextStatus = nextRem <= 0 ? 'consumed' : 'active';
    db.prepare('UPDATE items SET remaining_qty = ?, status = ? WHERE id = ? AND receipt_id = ?')
      .run(nextRem, nextStatus, itemId, receiptId);
    broadcastUpdate('receipts', userId);
    return res.json({ ok: true, remainingQty: nextRem, status: nextStatus });
  }

  if (!['active', 'consumed', 'wasted'].includes(status)) {
    return res.status(400).json({ error: '不正なステータスです' });
  }
  const nextRem = status === 'active' ? baseQty : 0;
  db.prepare('UPDATE items SET status = ?, remaining_qty = ? WHERE id = ? AND receipt_id = ?')
    .run(status, nextRem, itemId, receiptId);
  broadcastUpdate('receipts', userId);
  res.json({ ok: true, remainingQty: nextRem, status });
});

app.post('/api/import', requireAdmin, (req, res) => {
  const userId = resolveUserId(req);
  const { mode, data } = req.body;
  const receiptList = Array.isArray(data) ? data : (Array.isArray(data?.receipts) ? data.receipts : null);
  const incomeList = Array.isArray(data?.incomes) ? data.incomes : [];
  const stockList = Array.isArray(data?.stocks) ? data.stocks : [];
  const goalList = Array.isArray(data?.goals) ? data.goals : [];
  if (!receiptList) return res.status(400).json({ error: 'JSONフォーマットが不正です' });

  const runImport = db.transaction(() => {
    if (mode === 'overwrite') {
      db.prepare('DELETE FROM receipts WHERE user_id = ?').run(userId);
      if (incomeList.length > 0) db.prepare('DELETE FROM incomes WHERE user_id = ?').run(userId);
      if (stockList.length > 0) db.prepare('DELETE FROM stock_items WHERE user_id = ?').run(userId);
      if (goalList.length > 0) db.prepare('DELETE FROM savings_goals WHERE user_id = ?').run(userId);
    }
    for (const r of receiptList) {
      const id = r.id || `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const exists = db.prepare('SELECT id FROM receipts WHERE id = ?').get(id);
      if (exists) updateReceiptTx(id, { ...r, id }, userId);
      else insertReceiptTx({ ...r, id, userId });
    }
    const upsertInc = db.prepare(`
      INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        date = excluded.date, title = excluded.title, category = excluded.category,
        amount = excluded.amount, receiver = excluded.receiver, memo = excluded.memo
    `);
    for (const inc of incomeList) {
      const id = inc.id || `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      upsertInc.run(id, userId, inc.date || getTodayJST(), inc.title || '収入', inc.category || '給与・バイト', Number(inc.amount) || 0, inc.receiver || '自分', inc.memo || '');
    }
    const upsertStk = db.prepare(`
      INSERT INTO stock_items (id, user_id, name, category, storage, level, note)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name, category = excluded.category, storage = excluded.storage, level = excluded.level, note = excluded.note
    `);
    for (const st of stockList) {
      const id = st.id || `stk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      upsertStk.run(id, userId, st.name || '常備品', st.category || '日用品', st.storage || '常温', st.level || 'full', st.note || '');
    }
    const upsertGoal = db.prepare(`
      INSERT INTO savings_goals (id, user_id, title, target_amount, saved_amount, deadline, memo)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title, target_amount = excluded.target_amount, saved_amount = excluded.saved_amount, deadline = excluded.deadline, memo = excluded.memo
    `);
    for (const g of goalList) {
      const id = g.id || `goal_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      upsertGoal.run(id, userId, g.title || '貯金目標', Number(g.target_amount || g.targetAmount) || 0, Number(g.saved_amount || g.savedAmount) || 0, g.deadline || '', g.memo || '');
    }
  });
  runImport();
  writeAuditLog(req, 'DATA_IMPORT', `[${userId}] モード=${mode} レシート=${receiptList.length}件 収入=${incomeList.length}件`);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

app.delete('/api/receipts', requireAdmin, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM receipts WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM incomes WHERE user_id = ?').run(userId);
  writeAuditLog(req, 'DATA_RESET_ALL', `[${userId}] 対象ユーザーの全レシート・全収入データを削除`);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

// --- 買い物リスト API & Discord通知（ユーザー別） ---
async function notifyDiscordMessage(content) {
  const s = getAppSettings();
  const webhookUrl = (s.discordWebhook || '').trim();
  if (!webhookUrl) return;
  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content })
  }).catch(() => {});
}

app.get('/api/shopping', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM shopping_list WHERE user_id = ? ORDER BY checked ASC, created_at DESC').all(userId);
  res.json(rows.map((r) => ({ ...r, checked: Boolean(r.checked) })));
});

app.post('/api/shopping', requireAuth, async (req, res) => {
  const userId = resolveUserId(req);
  const { janCode = '', name, note = '', category = 'その他', storage = '冷蔵', qty = 1 } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: '商品名を入力してください' });
  const id = `s_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const cleanName = name.trim();
  const cleanNote = note.trim();
  const numQty = Math.max(1, Number(qty) || 1);

  db.prepare('INSERT INTO shopping_list (id, user_id, jan_code, name, note, category, storage, qty, checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)')
    .run(id, userId, String(janCode).trim(), cleanName, cleanNote, category, storage, numQty);
  broadcastUpdate('shopping', userId);

  if (getAppSettings().notifyShopping) {
    notifyDiscordMessage(`🛒 **買い物リストに追加** [${userId}]: ${cleanName} ×${numQty}${cleanNote ? `（メモ: ${cleanNote}）` : ''}`);
  }
  res.status(201).json({ id });
});

app.patch('/api/shopping/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { id } = req.params;
  const { checked, qty } = req.body || {};
  if (typeof checked === 'boolean') db.prepare('UPDATE shopping_list SET checked = ? WHERE id = ? AND user_id = ?').run(checked ? 1 : 0, id, userId);
  if (qty !== undefined) db.prepare('UPDATE shopping_list SET qty = ? WHERE id = ? AND user_id = ?').run(Math.max(1, Number(qty) || 1), id, userId);
  broadcastUpdate('shopping', userId);
  res.json({ ok: true });
});

app.delete('/api/shopping/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM shopping_list WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('shopping', userId);
  res.json({ ok: true });
});

app.delete('/api/shopping', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  if (req.query.onlyChecked === '1') {
    const checkedItems = db.prepare('SELECT name, qty FROM shopping_list WHERE checked = 1 AND user_id = ?').all(userId);
    db.prepare('DELETE FROM shopping_list WHERE checked = 1 AND user_id = ?').run(userId);
    if (getAppSettings().notifyShopping && checkedItems.length > 0) {
      const listStr = checkedItems.map((i) => `${i.name}×${i.qty}`).join('、');
      notifyDiscordMessage(`✅ **買い物完了・リスト消化** [${userId}]: ${listStr}`);
    }
  } else {
    db.prepare('DELETE FROM shopping_list WHERE user_id = ?').run(userId);
  }
  broadcastUpdate('shopping', userId);
  res.json({ ok: true });
});

// --- バックアップ＆期限通知（Discord + Web Push） ---
async function runBackup() {
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  const dest = path.join(BACKUP_DIR, `receipts_${stamp}.db`);
  await db.backup(dest);

  const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith('.db')).sort().reverse();
  files.slice(20).forEach((f) => fs.unlinkSync(path.join(BACKUP_DIR, f)));
  return path.basename(dest);
}

app.post('/api/admin/backup', requireAdmin, async (req, res) => {
  try {
    const filename = await runBackup();
    writeAuditLog(req, 'BACKUP_CREATE', filename);
    res.json({ ok: true, filename });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'バックアップに失敗しました' });
  }
});

app.get('/api/admin/backups/:filename', requireAdmin, (req, res) => {
  const safeName = path.basename(req.params.filename);
  const fullPath = path.join(BACKUP_DIR, safeName);
  if (!safeName.endsWith('.db') || !fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'バックアップファイルが見つかりません' });
  }
  writeAuditLog(req, 'BACKUP_DOWNLOAD', safeName);
  res.download(fullPath, safeName);
});

async function sendExpiryNotification(isTest = false) {
  const s = getAppSettings();
  const webhookUrl = (s.discordWebhook || '').trim();
  const notifyDays = Number(s.notifyDays ?? 3);

  const today = getTodayJST();
  const limitDate = new Date(today + 'T00:00:00Z');
  limitDate.setUTCDate(limitDate.getUTCDate() + notifyDays);
  const limitStr = limitDate.toISOString().slice(0, 10);

  const rows = db.prepare(`
    SELECT i.name, i.expiry_date, i.storage
    FROM items i
    WHERE i.status = 'active' AND i.expiry_date != '' AND i.expiry_date <= ?
    ORDER BY i.expiry_date ASC
  `).all(limitStr);

  if (rows.length === 0 && !isTest) return;

  const lines = rows.map((row) => {
    const diff = Math.round((new Date(row.expiry_date + 'T00:00:00Z') - new Date(today + 'T00:00:00Z')) / 86400000);
    const label = diff < 0 ? `【${Math.abs(diff)}日超過】` : diff === 0 ? '【今日まで】' : `【あと${diff}日】`;
    return `• ${label} **${row.name}** (${row.storage}) - 期限: ${row.expiry_date}`;
  });

  const content = rows.length > 0
    ? `**賞味期限アラート（${today}）**\n${lines.join('\n')}`
    : `**テスト通知（${today}）**\n現在、${notifyDays}日以内に期限が切れる食材はありません。`;

  const pushBody = rows.length > 0
    ? rows.slice(0, 5).map((r) => `${r.name}（${r.expiry_date}）`).join(' / ')
    : `現在、${notifyDays}日以内に期限が切れる食材はありません。`;
  await sendWebPushToAll({
    title: rows.length > 0 ? `賞味期限アラート（${rows.length}件）` : 'テスト通知（レシート＆賞味期限）',
    body: pushBody,
    url: '/'
  });

  if (webhookUrl) {
    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content })
    });
    if (!resp.ok && isTest) throw new Error(`Discord Webhook送信失敗: HTTP ${resp.status}`);
  } else if (isTest && db.prepare('SELECT COUNT(*) AS c FROM push_subscriptions').get().c === 0) {
    throw new Error('Discord Webhook URL と ブラウザPush通知のどちらも未設定です');
  }
}

app.post('/api/admin/notify-test', requireAdmin, async (req, res) => {
  try {
    await sendExpiryNotification(true);
    writeAuditLog(req, 'NOTIFY_TEST', 'テスト通知送信');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// 定期スケジュール実行
cron.schedule('15 0 * * *', () => {
  processRecurringExpenses(false);
  processRecurringIncomes(false);
});
if (cron.validate(BACKUP_CRON)) cron.schedule(BACKUP_CRON, () => runBackup().catch(console.error));
if (cron.validate(NOTIFY_CRON)) cron.schedule(NOTIFY_CRON, () => sendExpiryNotification(false).catch(console.error));

processRecurringExpenses(false);
processRecurringIncomes(false);

// --- サーバー起動 ---
function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) addresses.push(net.address);
    }
  }
  return addresses;
}

app.listen(PORT, '0.0.0.0', () => {
  const s = getAppSettings();
  console.log('==========================================');
  console.log('レシート＆賞味期限管理サーバー (ユーザー個別設定対応版) 起動');
  console.log(`ローカルアクセス     : http://localhost:${PORT}`);
  getLanAddresses().forEach((ip) => console.log(`他端末アクセス       : http://${ip}:${PORT}`));
  console.log(`Webログイン認証      : ${s.requireAppAuth ? '有効 (個別アカウント認証)' : '無効'}`);
  console.log(`管理画面ユーザー名     : ${s.adminUsername}`);
  console.log('==========================================');
});