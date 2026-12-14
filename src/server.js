require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const cron = require('node-cron');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  recognizeReceipt,
  generateMenuCandidates,
  diagnoseHousehold,
  getOcrEngineStatus,
  preloadOcrEngine
} = require('./ocr');

const app = express();
app.disable('x-powered-by');

const PORT = Number(process.env.PORT) || 3000;
const BIND_HOST = (process.env.BIND_HOST || '0.0.0.0').trim();
const ENV_APP_PASSWORD = (process.env.APP_PIN || '1234').trim();
const ENV_ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const ENV_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || 'admin1234').trim();
const BACKUP_CRON = process.env.BACKUP_CRON || '0 3 * * *';
const BACKUP_MAX_FILES = Math.max(1, Math.min(200, Number(process.env.BACKUP_MAX_FILES) || 20));
const BACKUP_ENCRYPT_KEY = (process.env.BACKUP_ENCRYPT_KEY || '').trim();
const COOKIE_SECURE_MODE = (process.env.COOKIE_SECURE || 'auto').trim().toLowerCase();
const SESSION_MAX_AGE_SEC = Math.max(300, Math.min(31536000, Number(process.env.SESSION_MAX_AGE_SEC) || 2592000));
const MIN_PASSWORD_LENGTH = Math.max(4, Math.min(128, Number(process.env.MIN_PASSWORD_LENGTH) || 8));
const PASSWORD_HISTORY_LIMIT = Math.max(0, Math.min(10, Number(process.env.PASSWORD_HISTORY_LIMIT) || 3));
const AUDIT_LOG_RETENTION_DAYS = Math.max(0, Math.min(3650, Number(process.env.AUDIT_LOG_RETENTION_DAYS) || 90));
const UPLOAD_RETENTION_DAYS = Math.max(0, Math.min(3650, Number(process.env.UPLOAD_RETENTION_DAYS) || 0));
const OCR_TIMEOUT_MS = Math.max(5000, Math.min(600000, Number(process.env.OCR_TIMEOUT_MS) || 120000));

const ALLOWED_IPS = new Set(
  (process.env.ALLOWED_IPS || '')
    .split(',')
    .map((ip) => ip.trim().replace(/^::ffff:/, ''))
    .filter(Boolean)
);

const rawTrustProxy = (process.env.TRUST_PROXY || 'false').trim();
if (rawTrustProxy === 'true') app.set('trust proxy', true);
else if (/^\d+$/.test(rawTrustProxy)) app.set('trust proxy', Number(rawTrustProxy));
else if (rawTrustProxy && rawTrustProxy !== 'false') app.set('trust proxy', rawTrustProxy);
else app.set('trust proxy', false);

const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_DURATION_MS = 5 * 60 * 1000;
const MAX_SSE_CLIENTS = 100;
const MAX_SSE_PER_IP = 8;

const DATA_DIR = path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const BACKUP_DIR = (process.env.BACKUP_DIR || '').trim()
  ? path.resolve(process.env.BACKUP_DIR.trim())
  : path.join(__dirname, 'backups');
const DB_PATH = path.join(DATA_DIR, 'receipts.db');

function hardenDirPermissions(dirPath) { try { fs.chmodSync(dirPath, 0o700); } catch {} }
function hardenFilePermissions(filePath) { try { fs.chmodSync(filePath, 0o600); } catch {} }

[DATA_DIR, UPLOAD_DIR, BACKUP_DIR].forEach((dir) => {
  fs.mkdirSync(dir, { recursive: true });
  hardenDirPermissions(dir);
});

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
['', '-wal', '-shm'].forEach((suffix) => {
  const p = `${DB_PATH}${suffix}`;
  if (fs.existsSync(p)) hardenFilePermissions(p);
});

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
    target_price INTEGER,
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

  CREATE TABLE IF NOT EXISTS settled_card_bills (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    method TEXT NOT NULL,
    pay_date TEXT NOT NULL,
    amount INTEGER NOT NULL,
    settled_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS split_settlements (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    settled_date TEXT NOT NULL,
    memo TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    ip TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS login_attempts (
    key TEXT PRIMARY KEY,
    count INTEGER DEFAULT 0,
    lock_until INTEGER DEFAULT 0,
    updated_at INTEGER DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS upload_owners (
    filename TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS password_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope_key TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    changed_at TEXT NOT NULL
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
    token_version INTEGER DEFAULT 1,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_items_receipt ON items(receipt_id);
  CREATE INDEX IF NOT EXISTS idx_items_expiry ON items(expiry_date);
  CREATE INDEX IF NOT EXISTS idx_incomes_date ON incomes(date);
  CREATE INDEX IF NOT EXISTS idx_pw_history_scope ON password_history(scope_key, id DESC);
  CREATE INDEX IF NOT EXISTS idx_settled_bills_user ON settled_card_bills(user_id);
  CREATE INDEX IF NOT EXISTS idx_split_settlements_user ON split_settlements(user_id, settled_date DESC);
`);

function ensureColumns(table, cols) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [col, def] of cols) {
    if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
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
  ['note', "TEXT DEFAULT ''"],
  ['target_price', 'INTEGER']
]);
ensureColumns('incomes', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('stock_items', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('savings_goals', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('recurring_expenses', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('recurring_incomes', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('user_settings', [['settings_json', "TEXT DEFAULT '{}'"], ['value_json', "TEXT DEFAULT '{}'"]]);
ensureColumns('user_profiles', [['token_version', 'INTEGER DEFAULT 1']]);

try {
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

function isPasswordHashed(val) { return typeof val === 'string' && val.startsWith('scrypt$') && val.split('$').length === 3; }

function hashPassword(plainPassword) {
  const pw = String(plainPassword || '');
  if (isPasswordHashed(pw)) return pw;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(inputPassword, storedHashOrPlain) {
  const input = String(inputPassword || ''), stored = String(storedHashOrPlain || '');
  if (!input || !stored) return false;
  if (isPasswordHashed(stored)) {
    const [, salt, keyHex] = stored.split('$');
    if (!salt || !keyHex) return false;
    try {
      const derivedBuf = crypto.scryptSync(input, salt, 64);
      const storedBuf = Buffer.from(keyHex, 'hex');
      if (derivedBuf.length !== storedBuf.length) return false;
      return crypto.timingSafeEqual(derivedBuf, storedBuf);
    } catch { return false; }
  }
  const a = Buffer.from(input), b = Buffer.from(stored);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getNowJSTStr() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19); }

function recordPasswordHistory(scopeKey, passwordHash) {
  if (PASSWORD_HISTORY_LIMIT <= 0 || !scopeKey || !passwordHash) return;
  try {
    db.prepare('INSERT INTO password_history (scope_key, password_hash, changed_at) VALUES (?, ?, ?)').run(scopeKey, passwordHash, getNowJSTStr());
    db.prepare('DELETE FROM password_history WHERE scope_key = ? AND id NOT IN (SELECT id FROM password_history WHERE scope_key = ? ORDER BY id DESC LIMIT ?)').run(scopeKey, scopeKey, PASSWORD_HISTORY_LIMIT);
  } catch (err) { console.warn('[PasswordHistory Warning]', err.message); }
}

function isPasswordReused(scopeKey, nextPlainPassword, currentHash) {
  if (PASSWORD_HISTORY_LIMIT <= 0) return false;
  if (currentHash && verifyPassword(nextPlainPassword, currentHash)) return true;
  try {
    const rows = db.prepare('SELECT password_hash FROM password_history WHERE scope_key = ? ORDER BY id DESC LIMIT ?').all(scopeKey, PASSWORD_HISTORY_LIMIT);
    return rows.some((r) => verifyPassword(nextPlainPassword, r.password_hash));
  } catch { return false; }
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length === 0) return false;
  try { return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')); } catch { return false; }
}

function cleanStr(val, maxLen = 200) { return String(val ?? '').trim().slice(0, maxLen); }

function isValidDateStr(val) {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function clampInt(val, min = 0, max = 100000000, fallback = 0) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toNullableInt(val, min = -100000000, max = 100000000) {
  if (val === '' || val === null || val === undefined || isNaN(Number(val))) return null;
  return clampInt(val, min, max, 0);
}

function isSafeObjectKey(key) { return typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype'; }

function withTimeout(promise, ms, label = '処理') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}がタイムアウトしました`)), ms);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

function getTodayJST() { return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); }
function getClientIp(req) { const raw = (req && (req.ip || req.socket?.remoteAddress)) || 'unknown'; return String(raw).replace(/^::ffff:/, ''); }
function sanitizeAuditDetail(detail) { return String(detail || '').replace(/(password|token|secret|key)\s*[:=]\s*\S+/gi, '$1=***').slice(0, 300); }

function pruneAuditLogs() {
  try {
    if (AUDIT_LOG_RETENTION_DAYS > 0) {
      const cutoffDate = new Date(Date.now() - AUDIT_LOG_RETENTION_DAYS * 86400 * 1000 + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
      db.prepare('DELETE FROM audit_logs WHERE timestamp < ?').run(cutoffDate);
    }
    db.prepare('DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT 500)').run();
  } catch (err) { console.error('[AuditLog Prune Error]', err.message); }
}

function writeAuditLog(req, action, detail = '') {
  try {
    const ip = req ? getClientIp(req) : 'system';
    db.prepare('INSERT INTO audit_logs (timestamp, ip, action, detail) VALUES (?, ?, ?, ?)').run(getNowJSTStr(), ip, cleanStr(action, 60), sanitizeAuditDetail(detail));
    pruneAuditLogs();
  } catch (err) { console.error('[AuditLog Error]', err.message); }
}

function runDbIntegrityCheck() {
  try {
    const res = db.pragma('integrity_check');
    const ok = Array.isArray(res) && res.length === 1 && String(res[0]?.integrity_check || '').toLowerCase() === 'ok';
    if (!ok) { console.error('[DB Integrity Warning]', res); writeAuditLog(null, 'DB_INTEGRITY_WARN', JSON.stringify(res)); }
    return ok;
  } catch (err) { console.error('[DB Integrity Error]', err.message); return false; }
}
runDbIntegrityCheck();
pruneAuditLogs();

// --- 複合ロック＆手動解除 ---
function getLockKeys(req, scope, accountName = '') {
  const ip = getClientIp(req);
  const ipKey = `${scope}:ip:${ip}`;
  const cleanAcct = cleanStr(accountName, 60).toLowerCase();
  const acctIpKey = cleanAcct ? `${scope}:acct:${cleanAcct}:${ip}` : null;
  return { ipKey, acctIpKey };
}

function checkSingleKeyLock(key) {
  if (!key) return { locked: false, remainSec: 0 };
  const rec = db.prepare('SELECT count, lock_until FROM login_attempts WHERE key = ?').get(key);
  if (!rec) return { locked: false, remainSec: 0 };
  const now = Date.now();
  if (rec.lock_until && now < rec.lock_until) return { locked: true, remainSec: Math.ceil((rec.lock_until - now) / 1000) };
  if (rec.lock_until && now >= rec.lock_until) db.prepare('DELETE FROM login_attempts WHERE key = ?').run(key);
  return { locked: false, remainSec: 0 };
}

function checkLoginLock(req, scope, accountName = '') {
  const { ipKey, acctIpKey } = getLockKeys(req, scope, accountName);
  const acctLock = checkSingleKeyLock(acctIpKey);
  if (acctLock.locked) return acctLock;
  return checkSingleKeyLock(ipKey);
}

function incrementSingleKeyFailure(req, scope, key, label) {
  if (!key) return { lockedNow: false, remainingAttempts: MAX_LOGIN_ATTEMPTS, lockSec: 0 };
  const now = Date.now();
  const cur = db.prepare('SELECT count FROM login_attempts WHERE key = ?').get(key);
  const nextCount = (cur ? Number(cur.count) : 0) + 1;
  if (nextCount >= MAX_LOGIN_ATTEMPTS) {
    const lockUntil = now + LOCK_DURATION_MS;
    db.prepare(`
      INSERT INTO login_attempts (key, count, lock_until, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET count = excluded.count, lock_until = excluded.lock_until, updated_at = excluded.updated_at
    `).run(key, nextCount, lockUntil, now);
    writeAuditLog(req, `${scope.toUpperCase()}_LOCKED`, `${label} ${MAX_LOGIN_ATTEMPTS}回連続失敗により5分間ロック`);
    return { lockedNow: true, remainingAttempts: 0, lockSec: Math.ceil(LOCK_DURATION_MS / 1000) };
  }
  db.prepare(`
    INSERT INTO login_attempts (key, count, lock_until, updated_at) VALUES (?, ?, 0, ?)
    ON CONFLICT(key) DO UPDATE SET count = excluded.count, lock_until = 0, updated_at = excluded.updated_at
  `).run(key, nextCount, now);
  return { lockedNow: false, remainingAttempts: MAX_LOGIN_ATTEMPTS - nextCount, lockSec: 0 };
}

function recordLoginFailure(req, scope, accountName = '') {
  const { ipKey, acctIpKey } = getLockKeys(req, scope, accountName);
  incrementSingleKeyFailure(req, scope, ipKey, `IP:${getClientIp(req)}`);
  if (acctIpKey) return incrementSingleKeyFailure(req, scope, acctIpKey, `アカウント「${accountName}」`);
  return checkSingleKeyLock(ipKey);
}

function clearLoginFailure(req, scope, accountName = '') {
  const { ipKey, acctIpKey } = getLockKeys(req, scope, accountName);
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(ipKey);
  if (acctIpKey) db.prepare('DELETE FROM login_attempts WHERE key = ?').run(acctIpKey);
}

function getActiveLocks() {
  const now = Date.now();
  db.prepare('DELETE FROM login_attempts WHERE lock_until > 0 AND lock_until <= ?').run(now);
  return db.prepare('SELECT key, count, lock_until, updated_at FROM login_attempts ORDER BY updated_at DESC').all().map((r) => ({
    key: r.key,
    count: Number(r.count) || 0,
    locked: Number(r.lock_until) > now,
    remainSec: Number(r.lock_until) > now ? Math.ceil((Number(r.lock_until) - now) / 1000) : 0
  }));
}

// --- API レート制限 ---
function createRateLimiter({ windowMs, max, scope, message }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits.entries()) { if (now - v.start >= windowMs) hits.delete(k); }
  }, Math.min(windowMs, 60000)).unref();
  return (req, res, next) => {
    const key = `${scope}:${getClientIp(req)}`;
    const now = Date.now();
    let rec = hits.get(key);
    if (!rec || now - rec.start >= windowMs) { rec = { count: 1, start: now }; hits.set(key, rec); return next(); }
    rec.count += 1;
    if (rec.count > max) {
      const retryAfter = Math.max(1, Math.ceil((windowMs - (now - rec.start)) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: message || `リクエストが多すぎます。${retryAfter}秒後に再試行してください。` });
    }
    return next();
  };
}

const apiGeneralLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 240, scope: 'api', message: 'リクエストが集中しています。少し待ってから再試行してください。' });
const authLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 20, scope: 'auth', message: '認証リクエストが多すぎます。しばらく待ってから再試行してください。' });
const heavyAiLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 15, scope: 'ai', message: 'OCR/AI処理の実行回数が上限に達しました。1分ほど待ってから再試行してください。' });

// --- アプリ設定管理 ---
const DEFAULT_USER_PREFS = {
  avatarIcon: '👤',
  payers: ['自分'],
  defaultPayer: '自分',
  categories: [
    '生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍',
    '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', '固定費・サブスク', 'その他'
  ],
  categoryBudgets: {},
  incomeCategories: ['給与・バイト', '仕送り・お小遣い', '臨時収入・ボーナス', 'ポイント還元・キャッシュバック', 'フリマ・売却益', 'その他'],
  paymentMethods: ['現金', 'クレジットカード', 'PayPay・QR決済', '電子マネー・交通系IC', 'デビットカード', 'ポイント・商品券', '口座振替', 'その他'],
  paymentSchedules: { 'クレジットカード': { enabled: true, closingDay: 31, payMonthOffset: 1, payDay: 27 } },
  quickPresets: [
    { id: 'qp_1', label: '☕ コーヒー', store: 'コンビニ', name: 'コーヒー', amount: 150, category: '飲料・酒', paymentMethod: 'PayPay・QR決済' },
    { id: 'qp_2', label: '🍵 自販機飲料', store: '自販機', name: 'ペットボトル飲料', amount: 160, category: '飲料・酒', paymentMethod: '電子マネー・交通系IC' },
    { id: 'qp_3', label: '🍱 ランチ', store: 'コンビニ・外食', name: '昼食代', amount: 650, category: '加工食品・冷凍', paymentMethod: 'PayPay・QR決済' }
  ],
  shoppingTemplates: [
    { id: 'tpl_1', title: '🥛 毎週の定番セット', items: [{ name: '牛乳 1L', qty: 1 }, { name: '卵 10個パック', qty: 1 }, { name: '食パン 6枚切り', qty: 1 }] },
    { id: 'tpl_2', title: '🍛 カレー材料セット', items: [{ name: 'カレールウ', qty: 1 }, { name: '鶏むね肉 500g', qty: 1 }, { name: '玉ねぎ', qty: 2 }, { name: 'にんじん', qty: 1 }] }
  ],
  storeSales: [{ id: 'sale_1', store: 'イオン', type: 'dom', values: [20, 30], label: 'お客様感謝デー 5%OFF' }],
  storages: ['冷蔵', '冷凍', '常温'],
  defaultPayment: '現金',
  defaultTaxType: '内税',
  expiryWarnDays: 3,
  monthlyBudget: 50000,
  autoUpdateBarcodeOnSave: true
};

const DEFAULT_SETTINGS = {
  requireAppAuth: true,
  adminUsername: ENV_ADMIN_USERNAME,
  adminPassword: ENV_ADMIN_PASSWORD,
  sessionSecret: '',
  users: [{ id: 'default', name: 'メインユーザー', password: ENV_APP_PASSWORD }],
  ...DEFAULT_USER_PREFS,
  ocrEngine: 'transformers',
  ocrMaxSide: Number(process.env.OCR_MAX_IMAGE_SIDE || 1260),
  ocrAutoRun: true
};

function getAppSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const stored = {};
  for (const r of rows) {
    if (!isSafeObjectKey(r.key)) continue;
    try { stored[r.key] = JSON.parse(r.value); } catch { stored[r.key] = r.value; }
  }
  return { ...DEFAULT_SETTINGS, ...stored };
}

function saveAppSettings(partial) {
  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const tx = db.transaction((obj) => {
    for (const [k, v] of Object.entries(obj)) {
      if (isSafeObjectKey(k) && k in DEFAULT_SETTINGS && v !== undefined) upsert.run(k, JSON.stringify(v));
    }
  });
  tx(partial);
}

let usingEphemeralSecretWarning = false;
function getSessionSecret() {
  const envSecret = (process.env.SESSION_SECRET || '').trim();
  if (envSecret.length >= 32) return envSecret;
  if (envSecret.length > 0 && envSecret.length < 32) {
    usingEphemeralSecretWarning = true;
    return crypto.createHash('sha256').update(envSecret).digest('hex');
  }
  const s = getAppSettings();
  if (s.sessionSecret && String(s.sessionSecret).length >= 32) return String(s.sessionSecret);
  usingEphemeralSecretWarning = true;
  const generated = crypto.randomBytes(32).toString('hex');
  saveAppSettings({ sessionSecret: generated });
  return generated;
}
const SESSION_SECRET = getSessionSecret();

function getUsersList() {
  const s = getAppSettings();
  const baseList = Array.isArray(s.users) && s.users.length > 0
    ? s.users.map((u, idx) => ({ id: cleanStr(u.id, 40) || (idx === 0 ? 'default' : `u_${idx}`), name: cleanStr(u.name, 50) || `ユーザー${idx + 1}`, password: String(u.password || '').trim() }))
    : [{ id: 'default', name: 'メインユーザー', password: ENV_APP_PASSWORD }];
  const profileRows = db.prepare('SELECT user_id, display_name, password_hash, token_version FROM user_profiles').all();
  const profileMap = new Map(profileRows.map((p) => [p.user_id, p]));
  return baseList.map((u) => {
    const prof = profileMap.get(u.id);
    return {
      id: u.id,
      name: prof && prof.display_name ? prof.display_name : u.name,
      passwordHash: prof && prof.password_hash ? prof.password_hash : (u.password || ENV_APP_PASSWORD),
      tokenVersion: prof && prof.token_version ? Number(prof.token_version) : 1
    };
  });
}

function upsertUserProfiles(users, bumpTokenVersionIds = new Set()) {
  const stmt = db.prepare(`
    INSERT INTO user_profiles (user_id, display_name, password_hash, token_version, updated_at)
    VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET
      display_name = excluded.display_name, password_hash = excluded.password_hash,
      token_version = CASE WHEN ? = 1 THEN user_profiles.token_version + 1 ELSE user_profiles.token_version END,
      updated_at = CURRENT_TIMESTAMP
  `);
  const tx = db.transaction((list) => {
    for (const u of list) stmt.run(u.id, u.name, hashPassword(u.passwordHash || u.password), bumpTokenVersionIds.has(u.id) ? 1 : 0);
  });
  tx(users);
}

function revokeAllUserSessions() {
  const users = getUsersList();
  upsertUserProfiles(users, new Set(users.map((u) => u.id)));
}

function migratePlaintextPasswords() {
  const s = getAppSettings();
  let settingsChanged = false;
  const updates = {};
  if (s.adminPassword && !isPasswordHashed(s.adminPassword)) {
    const hashedAdmin = hashPassword(s.adminPassword);
    updates.adminPassword = hashedAdmin;
    recordPasswordHistory('admin', hashedAdmin);
    settingsChanged = true;
  }
  const users = getUsersList();
  let usersChanged = false;
  const migratedUsers = users.map((u) => {
    const hashed = hashPassword(u.passwordHash);
    if (hashed !== u.passwordHash) usersChanged = true;
    return { id: u.id, name: u.name, password: hashed, passwordHash: hashed, tokenVersion: u.tokenVersion };
  });
  if (usersChanged || db.prepare('SELECT COUNT(*) AS c FROM user_profiles').get().c === 0) {
    updates.users = migratedUsers.map(({ id, name, password }) => ({ id, name, password }));
    upsertUserProfiles(migratedUsers);
    for (const u of migratedUsers) recordPasswordHistory(`user:${u.id}`, u.passwordHash);
    settingsChanged = true;
  }
  if (settingsChanged) {
    saveAppSettings(updates);
    console.log('[Security] パスワードをソルト付きハッシュ形式へ自動移行しました');
  }
}
migratePlaintextPasswords();

function hasWeakDefaultCredentials() {
  const s = getAppSettings();
  const adminWeak = verifyPassword('admin', s.adminPassword) || verifyPassword('admin1234', s.adminPassword);
  const anyUserWeak = getUsersList().some((u) => verifyPassword('0000', u.passwordHash) || verifyPassword('1234', u.passwordHash));
  return Boolean(adminWeak || anyUserWeak);
}

function findUserByAccountName(accountInput) {
  const target = cleanStr(accountInput, 60).toLowerCase();
  if (!target) return null;
  return getUsersList().find((u) => u.name.toLowerCase() === target || u.id.toLowerCase() === target) || null;
}

function sanitizeUserPrefsPayload(body, basePrefs) {
  const out = {};
  if (typeof body.avatarIcon === 'string' && body.avatarIcon.trim()) out.avatarIcon = body.avatarIcon.trim().slice(0, 8);
  if (Array.isArray(body.payers) && body.payers.length > 0) out.payers = body.payers.slice(0, 30).map((x) => cleanStr(x, 30)).filter(Boolean);
  if (typeof body.defaultPayer === 'string') out.defaultPayer = cleanStr(body.defaultPayer, 30);
  if (Array.isArray(body.categories) && body.categories.length > 0) out.categories = body.categories.slice(0, 50).map((x) => cleanStr(x, 30)).filter(Boolean);
  if (body.categoryBudgets && typeof body.categoryBudgets === 'object' && !Array.isArray(body.categoryBudgets)) {
    const cleanBudgets = {};
    for (const [cat, amt] of Object.entries(body.categoryBudgets).slice(0, 50)) {
      if (!isSafeObjectKey(cat)) continue;
      const num = clampInt(amt, 0, 100000000, 0);
      if (num > 0) cleanBudgets[cleanStr(cat, 30)] = num;
    }
    out.categoryBudgets = cleanBudgets;
  }
  if (Array.isArray(body.incomeCategories) && body.incomeCategories.length > 0) out.incomeCategories = body.incomeCategories.slice(0, 50).map((x) => cleanStr(x, 30)).filter(Boolean);
  if (Array.isArray(body.paymentMethods) && body.paymentMethods.length > 0) out.paymentMethods = body.paymentMethods.slice(0, 50).map((x) => cleanStr(x, 30)).filter(Boolean);
  if (body.paymentSchedules && typeof body.paymentSchedules === 'object' && !Array.isArray(body.paymentSchedules)) {
    const cleaned = {};
    for (const [method, rule] of Object.entries(body.paymentSchedules).slice(0, 50)) {
      if (!isSafeObjectKey(method) || !rule || typeof rule !== 'object') continue;
      cleaned[cleanStr(method, 30)] = { enabled: Boolean(rule.enabled), closingDay: clampInt(rule.closingDay, 1, 31, 31), payMonthOffset: clampInt(rule.payMonthOffset ?? 1, 0, 2, 1), payDay: clampInt(rule.payDay, 1, 31, 27) };
    }
    out.paymentSchedules = cleaned;
  }
  if (Array.isArray(body.quickPresets)) {
    out.quickPresets = body.quickPresets.slice(0, 40).map((p, idx) => ({ id: cleanStr(p.id, 40) || `qp_${Date.now()}_${idx}`, label: cleanStr(p.label || p.name || '定型支出', 40), store: cleanStr(p.store || 'コンビニ', 50), name: cleanStr(p.name || p.label || '定型支出', 60), amount: clampInt(p.amount, 1, 10000000, 1), category: cleanStr(p.category || 'その他', 30), paymentMethod: cleanStr(p.paymentMethod || '現金', 30) }));
  }
  if (Array.isArray(body.shoppingTemplates)) {
    out.shoppingTemplates = body.shoppingTemplates.slice(0, 40).map((t, idx) => ({ id: cleanStr(t.id, 40) || `tpl_${Date.now()}_${idx}`, title: cleanStr(t.title || '定例セット', 50), items: Array.isArray(t.items) ? t.items.slice(0, 50).map((it) => ({ name: cleanStr(it.name, 80), qty: clampInt(it.qty, 1, 999, 1) })).filter((it) => it.name) : [] }));
  }
  if (Array.isArray(body.storeSales)) {
    out.storeSales = body.storeSales.slice(0, 50).map((s, idx) => ({ id: cleanStr(s.id, 40) || `sale_${Date.now()}_${idx}`, store: cleanStr(s.store, 50), type: s.type === 'dow' ? 'dow' : 'dom', values: Array.isArray(s.values) ? s.values.slice(0, 31).map((n) => clampInt(n, 0, 31, 1)) : [], label: cleanStr(s.label || '特売日', 50) })).filter((s) => s.store);
  }
  if (Array.isArray(body.storages) && body.storages.length > 0) out.storages = body.storages.slice(0, 30).map((x) => cleanStr(x, 20)).filter(Boolean);
  if (typeof body.defaultPayment === 'string') out.defaultPayment = cleanStr(body.defaultPayment, 30);
  if (typeof body.defaultTaxType === 'string' && (body.defaultTaxType === '内税' || body.defaultTaxType === '外税')) out.defaultTaxType = body.defaultTaxType;
  if (body.expiryWarnDays !== undefined) out.expiryWarnDays = clampInt(body.expiryWarnDays, 0, 60, 3);
  if (body.monthlyBudget !== undefined) out.monthlyBudget = clampInt(body.monthlyBudget, 0, 100000000, 0);
  if (typeof body.autoUpdateBarcodeOnSave === 'boolean') out.autoUpdateBarcodeOnSave = body.autoUpdateBarcodeOnSave;
  return basePrefs ? { ...basePrefs, ...out } : out;
}

function getUserSettings(userId = 'default') {
  const globalS = getAppSettings(), basePrefs = {};
  for (const k of Object.keys(DEFAULT_USER_PREFS)) basePrefs[k] = globalS[k];
  const row = db.prepare('SELECT settings_json, value_json FROM user_settings WHERE user_id = ?').get(userId);
  if (!row) return basePrefs;
  const raw = (row.settings_json && row.settings_json !== '{}') ? row.settings_json : row.value_json;
  if (!raw) return basePrefs;
  try { return { ...basePrefs, ...JSON.parse(raw) }; } catch { return basePrefs; }
}

function saveUserSettings(userId, partialBody) {
  const current = getUserSettings(userId), merged = sanitizeUserPrefsPayload(partialBody, current), serialized = JSON.stringify(merged);
  db.prepare(`
    INSERT INTO user_settings (user_id, settings_json, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(user_id) DO UPDATE SET settings_json = excluded.settings_json, updated_at = CURRENT_TIMESTAMP
  `).run(userId, serialized);
  return merged;
}

function signToken(payload) { return crypto.createHmac('sha256', SESSION_SECRET).update(String(payload)).digest('hex'); }
function getAppAuthToken(user) { return signToken(`receipt-app:${user.id}:${user.tokenVersion || 1}:${user.passwordHash}`); }
function getAdminToken() { const s = getAppSettings(); return signToken(`receipt-admin:${String(s.adminUsername || ENV_ADMIN_USERNAME)}:${String(s.adminPassword || ENV_ADMIN_PASSWORD)}`); }
function deriveCsrfToken(sessionSig) { return sessionSig ? signToken(`csrf:${sessionSig}`) : ''; }
function shouldUseSecureCookie(req) { if (COOKIE_SECURE_MODE === 'true') return true; if (COOKIE_SECURE_MODE === 'false') return false; return Boolean(req && (req.secure || req.headers['x-forwarded-proto'] === 'https')); }

function buildCookie(req, name, value, maxAgeSec, httpOnly = true) {
  const parts = [`${name}=${value}`, 'SameSite=Lax', 'Path=/', `Max-Age=${maxAgeSec}`];
  if (httpOnly) parts.push('HttpOnly');
  if (shouldUseSecureCookie(req)) parts.push('Secure');
  return parts.join('; ');
}

function parseCookies(req) {
  const header = req.headers.cookie || '', map = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim(), rawVal = part.slice(idx + 1).trim();
      try { map[k] = decodeURIComponent(rawVal); } catch { map[k] = rawVal; }
    }
  });
  return map;
}

function isAuthenticated(req) {
  const s = getAppSettings();
  if (!s.requireAppAuth) return true;
  const cookies = parseCookies(req);
  if (!cookies.rm_auth || !cookies.rm_user) return false;
  const user = getUsersList().find((u) => u.id === String(cookies.rm_user).trim());
  if (!user || !user.passwordHash) return false;
  return safeEqualHex(cookies.rm_auth, getAppAuthToken(user));
}

function isAdminAuthenticated(req) {
  if (!isAuthenticated(req)) return false;
  const cookies = parseCookies(req);
  return Boolean(cookies.rm_admin) && safeEqualHex(cookies.rm_admin, getAdminToken());
}

function requireAuth(req, res, next) { if (isAuthenticated(req)) return next(); res.status(401).json({ error: 'ログイン認証が必要です' }); }
function requireAdmin(req, res, next) { if (isAdminAuthenticated(req)) return next(); res.status(403).json({ error: '管理画面パスワードの認証が必要です' }); }

function resolveUserId(req) {
  const cookies = parseCookies(req), cookieUser = String(cookies.rm_user || '').trim(), users = getUsersList();
  const baseUser = users.some((u) => u.id === cookieUser) ? cookieUser : users[0].id;
  if (!isAuthenticated(req)) return users.some((u) => u.id === 'default') ? 'default' : users[0].id;
  if (isAdminAuthenticated(req)) {
    const requested = String(req.query?.userId || req.body?.userId || req.headers['x-user-id'] || '').trim();
    if (requested && users.some((u) => u.id === requested)) return requested;
  }
  return baseUser;
}

function getPublicSettings(req = null) {
  const s = getAppSettings(), authed = req ? isAuthenticated(req) : false, adminAuthed = req ? isAdminAuthenticated(req) : false;
  const currentUserId = req ? resolveUserId(req) : 'default', uPrefs = getUserSettings(currentUserId);
  const allUsers = getUsersList().map(({ id, name }) => ({ id, name }));
  const visibleUsers = (authed && adminAuthed) ? allUsers : allUsers.filter((u) => u.id === currentUserId);
  return {
    users: visibleUsers.length > 0 ? visibleUsers : [allUsers[0]],
    currentUserId,
    currentUserName: (allUsers.find((u) => u.id === currentUserId) || allUsers[0]).name,
    minPasswordLength: MIN_PASSWORD_LENGTH,
    weakCredentialsWarning: hasWeakDefaultCredentials(),
    ...uPrefs,
    ocrEngine: s.ocrEngine,
    ocrMaxSide: Number(s.ocrMaxSide) || 1260,
    ocrAutoRun: Boolean(s.ocrAutoRun)
  };
}

const sseClients = new Set();
function broadcastUpdate(type = 'all', targetUserId = null) {
  const payload = `data: ${JSON.stringify({ type, userId: targetUserId, ts: Date.now() })}\n\n`;
  for (const client of sseClients) {
    if (type === 'settings' || !targetUserId || client.userId === targetUserId) client.res.write(payload);
  }
}

app.use((req, res, next) => {
  if (ALLOWED_IPS.size > 0) {
    const ip = getClientIp(req);
    if (!ALLOWED_IPS.has(ip)) { writeAuditLog(req, 'IP_BLOCKED', `許可外IPからのアクセス拒否: ${ip}`); return res.status(403).json({ error: 'アクセスが許可されていないIPアドレスです' }); }
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (shouldUseSecureCookie(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const expectedHost = String(req.headers.host || '').toLowerCase(), origin = String(req.headers.origin || '').trim(), referer = String(req.headers.referer || '').trim();
  if (origin && expectedHost) {
    try { if (new URL(origin).host.toLowerCase() !== expectedHost) { writeAuditLog(req, 'CSRF_ORIGIN_BLOCKED', `不正Origin: ${origin}`); return res.status(403).json({ error: '不正なオリジンからのリクエストです' }); } }
    catch { return res.status(403).json({ error: '不正なOriginヘッダーです' }); }
  } else if (!origin && referer && expectedHost) {
    try { if (new URL(referer).host.toLowerCase() !== expectedHost) { writeAuditLog(req, 'CSRF_REFERER_BLOCKED', `不正Referer: ${referer}`); return res.status(403).json({ error: '不正なリファラーからのリクエストです' }); } } catch {}
  }
  if (!String(req.headers['x-requested-with'] || '').trim()) return res.status(403).json({ error: 'CSRF保護ヘッダー（X-Requested-With）が必要です' });
  const cookies = parseCookies(req), csrfTokenHeader = String(req.headers['x-csrf-token'] || '').trim();
  if (cookies.rm_csrf && (!csrfTokenHeader || !safeEqualHex(csrfTokenHeader, cookies.rm_csrf))) {
    writeAuditLog(req, 'CSRF_TOKEN_MISMATCH', `パス: ${req.path}`);
    return res.status(403).json({ error: 'CSRFトークンが一致しません。ページを再読み込みしてください。' });
  }
  return next();
});

// --- Multer（画像アップロード + マジックナンバー検証 + 期限切れ整理） ---
const multerStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic'].includes(ext) ? ext : '.jpg';
    cb(null, `rcpt_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${safeExt}`);
  }
});
const upload = multer({
  storage: multerStorage,
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('画像ファイルのみアップロードできます'));
  }
});

function verifyImageMagicBytes(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (bytesRead < 4) return false;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return true;
    if (bytesRead >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') return true;
    return false;
  } catch { return false; }
}

function cleanupStaleUnlinkedUploads(maxAgeMs = 24 * 3600 * 1000) {
  try {
    const usedNames = new Set(db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path)));
    const cutoff = Date.now() - maxAgeMs;
    const staleRows = db.prepare('SELECT filename FROM upload_owners WHERE created_at < ?').all(cutoff);
    for (const row of staleRows) {
      if (usedNames.has(row.filename)) continue;
      const full = path.join(UPLOAD_DIR, path.basename(row.filename));
      if (fs.existsSync(full)) { try { fs.unlinkSync(full); } catch {} }
      db.prepare('DELETE FROM upload_owners WHERE filename = ?').run(row.filename);
    }

    if (UPLOAD_RETENTION_DAYS > 0) {
      const retentionMs = UPLOAD_RETENTION_DAYS * 86400 * 1000;
      const now = Date.now();
      for (const f of fs.readdirSync(UPLOAD_DIR)) {
        const full = path.join(UPLOAD_DIR, f);
        try {
          const st = fs.statSync(full);
          if (now - st.mtimeMs > retentionMs) {
            fs.unlinkSync(full);
            db.prepare('DELETE FROM upload_owners WHERE filename = ?').run(f);
            db.prepare("UPDATE receipts SET image_path = '' WHERE image_path = ?").run(`/uploads/${f}`);
          }
        } catch {}
      }
    }
  } catch (err) { console.warn('[StaleUploadCleanup Warning]', err.message); }
}

app.use('/api/import', express.json({ limit: '15mb' }));
app.use('/api/admin/restore', express.json({ limit: '50mb' }));
app.use(express.json({ limit: '2mb' }));
app.use('/api', apiGeneralLimiter);
app.use(express.static(path.join(__dirname, 'public')));

app.get('/uploads/:filename', requireAuth, (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  if (!safeName || safeName !== req.params.filename) return res.status(400).json({ error: '不正なファイル名です' });
  const fullPath = path.join(UPLOAD_DIR, safeName);
  if (!fs.existsSync(fullPath)) return res.status(404).json({ error: 'ファイルが見つかりません' });

  if (!isAdminAuthenticated(req)) {
    const userId = resolveUserId(req);
    const imagePath = `/uploads/${safeName}`;
    const ownedByReceipt = db.prepare('SELECT 1 FROM receipts WHERE image_path = ? AND user_id = ? LIMIT 1').get(imagePath, userId);
    const ownedByUpload = db.prepare('SELECT 1 FROM upload_owners WHERE filename = ? AND user_id = ? LIMIT 1').get(safeName, userId);
    if (!ownedByReceipt && !ownedByUpload) return res.status(403).json({ error: 'この画像へのアクセス権限がありません' });
  }

  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('Content-Disposition', 'inline');
  res.sendFile(fullPath);
});

app.get('/api/health', (req, res) => { res.json({ ok: true }); });

// --- 認証 API ---
app.get('/api/auth/status', (req, res) => {
  const s = getAppSettings(), users = getUsersList(), cookies = parseCookies(req);
  const currentUser = users.find((u) => u.id === (cookies.rm_user || 'default')) || users[0];
  res.json({
    authRequired: Boolean(s.requireAppAuth),
    authenticated: isAuthenticated(req),
    isAdmin: isAdminAuthenticated(req),
    userId: currentUser.id,
    userName: currentUser.name,
    adminUsername: cleanStr(s.adminUsername || ENV_ADMIN_USERNAME, 50),
    minPasswordLength: MIN_PASSWORD_LENGTH,
    weakCredentialsWarning: hasWeakDefaultCredentials()
  });
});

app.post('/api/auth/login', authLimiter, (req, res) => {
  const { username, accountName, password } = req.body || {};
  const inputName = cleanStr(username ?? accountName, 60);
  const inputPw = String(password || '');

  const lock = checkLoginLock(req, 'app', inputName);
  if (lock.locked) return res.status(429).json({ error: `試行回数上限に達しました。あと ${lock.remainSec} 秒待ってから再試行してください。` });
  if (!inputName || !inputPw) return res.status(400).json({ error: 'アカウント名とパスワードを入力してください' });

  const matchedUser = findUserByAccountName(inputName);
  if (matchedUser && matchedUser.passwordHash && verifyPassword(inputPw, matchedUser.passwordHash)) {
    clearLoginFailure(req, 'app', inputName);
    const authToken = getAppAuthToken(matchedUser);
    const csrfToken = deriveCsrfToken(authToken);
    writeAuditLog(req, 'LOGIN_SUCCESS', `アカウント「${matchedUser.name}」(${matchedUser.id}) ログイン成功`);
    res.setHeader('Set-Cookie', [
      buildCookie(req, 'rm_auth', authToken, SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_user', encodeURIComponent(matchedUser.id), SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_csrf', csrfToken, SESSION_MAX_AGE_SEC, false)
    ]);
    return res.json({ ok: true, userId: matchedUser.id, userName: matchedUser.name, csrfToken });
  }

  const fail = recordLoginFailure(req, 'app', inputName);
  if (fail.lockedNow) return res.status(429).json({ error: `パスワードを${MAX_LOGIN_ATTEMPTS}回連続で間違えたため、5分間ロックされました。` });
  writeAuditLog(req, 'LOGIN_FAIL', `アカウント「${inputName}」ログイン失敗（残り試行回数: ${fail.remainingAttempts}）`);
  res.status(401).json({ error: `アカウント名またはパスワードが正しくありません（残り ${fail.remainingAttempts} 回）` });
});

app.post('/api/auth/logout', (req, res) => {
  writeAuditLog(req, 'LOGOUT', 'ログアウト実行');
  res.setHeader('Set-Cookie', [
    buildCookie(req, 'rm_auth', '', 0, true),
    buildCookie(req, 'rm_admin', '', 0, true),
    buildCookie(req, 'rm_user', '', 0, true),
    buildCookie(req, 'rm_csrf', '', 0, false)
  ]);
  res.json({ ok: true });
});

app.post('/api/admin/login', authLimiter, (req, res) => {
  const s = getAppSettings();
  const { username, accountName, password } = req.body || {};
  const inputAdminUser = cleanStr(username ?? accountName, 60);
  const inputPw = String(password || '');

  const lock = checkLoginLock(req, 'admin', inputAdminUser);
  if (lock.locked) return res.status(429).json({ error: `管理ログインがロックされています。あと ${lock.remainSec} 秒お待ちください。` });

  const expectedAdminUser = cleanStr(s.adminUsername || ENV_ADMIN_USERNAME, 60);
  const currentPwHash = String(s.adminPassword || ENV_ADMIN_PASSWORD);
  const users = getUsersList();
  const isAdminUserValid = Boolean(inputAdminUser) && inputAdminUser.toLowerCase() === expectedAdminUser.toLowerCase();

  if (isAdminUserValid && verifyPassword(inputPw, currentPwHash)) {
    clearLoginFailure(req, 'admin', inputAdminUser);
    const cookies = parseCookies(req);
    const sessionUser = users.find((u) => u.id === (cookies.rm_user || ''));
    const targetUser = sessionUser || users[0];
    const adminTok = getAdminToken();
    const appTok = getAppAuthToken(targetUser);
    const csrfTok = deriveCsrfToken(adminTok);
    writeAuditLog(req, 'ADMIN_LOGIN', `管理者「${inputAdminUser}」ログイン成功（表示ユーザー: ${targetUser.name}）`);

    const respCookies = [
      buildCookie(req, 'rm_admin', adminTok, 86400, true),
      buildCookie(req, 'rm_user', encodeURIComponent(targetUser.id), SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_csrf', csrfTok, 86400, false)
    ];
    if (s.requireAppAuth) respCookies.push(buildCookie(req, 'rm_auth', appTok, SESSION_MAX_AGE_SEC, true));
    res.setHeader('Set-Cookie', respCookies);
    return res.json({ ok: true, userId: targetUser.id, userName: targetUser.name, csrfToken: csrfTok });
  }

  const fail = recordLoginFailure(req, 'admin', inputAdminUser);
  if (fail.lockedNow) return res.status(429).json({ error: `管理者認証を${MAX_LOGIN_ATTEMPTS}回連続で間違えたため、5分間ロックされました。` });
  writeAuditLog(req, 'ADMIN_LOGIN_FAIL', `管理者「${inputAdminUser}」ログイン失敗（残り試行回数: ${fail.remainingAttempts}）`);
  res.status(401).json({ error: `管理者ユーザー名またはパスワードが正しくありません（残り ${fail.remainingAttempts} 回）` });
});

app.post('/api/admin/logout', (req, res) => {
  writeAuditLog(req, 'ADMIN_LOGOUT', '管理画面をロック');
  res.setHeader('Set-Cookie', buildCookie(req, 'rm_admin', '', 0, true));
  res.json({ ok: true });
});

app.post('/api/admin/revoke-sessions', requireAdmin, (req, res) => {
  revokeAllUserSessions();
  writeAuditLog(req, 'REVOKE_ALL_SESSIONS', '全ユーザーの既存セッションを強制無効化しました');
  res.json({ ok: true });
});

app.get('/api/admin/locks', requireAdmin, (req, res) => { res.json(getActiveLocks()); });

app.post('/api/admin/locks/unlock', requireAdmin, (req, res) => {
  const key = cleanStr(req.body?.key, 140);
  if (!key) return res.status(400).json({ error: '解除対象のキーを指定してください' });
  db.prepare('DELETE FROM login_attempts WHERE key = ?').run(key);
  writeAuditLog(req, 'LOCK_UNLOCKED', `ロック解除: ${key}`);
  res.json({ ok: true });
});

// --- 監査ログ API ---
app.get('/api/admin/audit-logs', requireAdmin, (req, res) => {
  pruneAuditLogs();
  const rows = db.prepare('SELECT id, timestamp, ip, action, detail FROM audit_logs ORDER BY id DESC LIMIT 100').all();
  res.json(rows);
});

app.delete('/api/admin/audit-logs', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM audit_logs').run();
  writeAuditLog(req, 'AUDIT_LOG_CLEAR', '監査ログを初期化しました');
  res.json({ ok: true });
});

// --- 設定 API ---
app.get('/api/settings', requireAuth, (req, res) => { res.json(getPublicSettings(req)); });

app.post('/api/user-settings', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  saveUserSettings(userId, req.body || {});
  writeAuditLog(req, 'USER_SETTINGS_UPDATE', `[${userId}] 個別ユーザー設定を更新`);
  broadcastUpdate('settings', userId);
  res.json({ ok: true });
});

app.post('/api/user/password', requireAuth, authLimiter, (req, res) => {
  const userId = resolveUserId(req);
  const { currentPassword, newPassword } = req.body || {};
  const curPw = String(currentPassword || '');
  const nextPw = String(newPassword || '').trim();

  if (!curPw) return res.status(400).json({ error: '現在のパスワードを入力してください' });
  if (nextPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `新しいパスワードは${MIN_PASSWORD_LENGTH}文字以上で入力してください` });

  const users = getUsersList();
  const idx = users.findIndex((u) => u.id === userId);
  if (idx === -1) return res.status(404).json({ error: 'ユーザーが見つかりません' });

  const targetUser = users[idx];
  if (!verifyPassword(curPw, targetUser.passwordHash)) {
    writeAuditLog(req, 'USER_PW_CHANGE_FAIL', `[${userId}] 現在のパスワード不一致`);
    return res.status(401).json({ error: '現在のパスワードが正しくありません' });
  }
  if (isPasswordReused(`user:${userId}`, nextPw, targetUser.passwordHash)) {
    return res.status(400).json({ error: `直近${PASSWORD_HISTORY_LIMIT}回に使用したパスワードは再利用できません` });
  }

  const nextHash = hashPassword(nextPw);
  const nextVer = (targetUser.tokenVersion || 1) + 1;
  const updatedUser = { ...targetUser, password: nextHash, passwordHash: nextHash, tokenVersion: nextVer };
  users[idx] = updatedUser;

  const s = getAppSettings();
  saveAppSettings({ ...s, users: users.map((u) => ({ id: u.id, name: u.name, password: u.passwordHash })) });
  upsertUserProfiles(users, new Set([userId]));
  recordPasswordHistory(`user:${userId}`, nextHash);
  writeAuditLog(req, 'USER_PW_CHANGE', `[${userId}] 個人パスワードを変更`);

  const nextAuthTok = getAppAuthToken(updatedUser);
  res.setHeader('Set-Cookie', [
    buildCookie(req, 'rm_auth', nextAuthTok, SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_user', encodeURIComponent(updatedUser.id), SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_csrf', deriveCsrfToken(nextAuthTok), SESSION_MAX_AGE_SEC, false)
  ]);
  res.json({ ok: true });
});

function getStorageStats() {
  const usedPaths = new Set(db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path)));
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
  const stores = db.prepare('SELECT store, COUNT(*) AS count FROM receipts GROUP BY store ORDER BY count DESC').all();
  const itemNames = db.prepare('SELECT name, COUNT(*) AS count FROM items GROUP BY name ORDER BY count DESC').all();

  return {
    dbSizeKB, receiptCount, incomeCount, itemCount, barcodeCount,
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
    .filter((f) => f.endsWith('.db') || f.endsWith('.enc') || f.endsWith('.rmbak'))
    .sort()
    .reverse()
    .map((f) => {
      const stat = fs.statSync(path.join(BACKUP_DIR, f));
      return { filename: f, sizeKB: Math.round(stat.size / 1024), mtime: stat.mtime };
    });

  const safeUsers = getUsersList().map(({ id, name }) => ({ id, name, password: '' }));
  res.json({
    ...getPublicSettings(req),
    users: safeUsers,
    requireAppAuth: Boolean(s.requireAppAuth),
    adminUsername: cleanStr(s.adminUsername || ENV_ADMIN_USERNAME, 50),
    backups,
    locks: getActiveLocks(),
    ocrStatus: getOcrEngineStatus(),
    stats: getStorageStats(),
    lanAddresses: getLanAddresses().map((ip) => `http://${ip}:${PORT}`)
  });
});

app.post('/api/admin/ocr/preload', requireAdmin, heavyAiLimiter, async (req, res) => {
  try {
    const engine = req.body?.engine === 'tesseract' ? 'tesseract' : 'transformers';
    const status = await withTimeout(preloadOcrEngine(engine), Math.max(OCR_TIMEOUT_MS, 300000), 'OCRエンジン事前ロード');
    writeAuditLog(req, 'OCR_PRELOAD', `エンジン=${engine}`);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message || 'OCR事前ロードに失敗しました' });
  }
});

app.post('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  const updates = {};
  const bumpedUserIds = new Set();

  if (typeof body.requireAppAuth === 'boolean') updates.requireAppAuth = body.requireAppAuth;

  if (Array.isArray(body.users) && body.users.length > 0) {
    if (body.users.length > 50) return res.status(400).json({ error: 'ユーザー数は50件以下にしてください' });
    const existingList = getUsersList(), existingMap = new Map(existingList.map((u) => [u.id, u]));
    const sanitized = [];

    for (let idx = 0; idx < body.users.length; idx++) {
      const u = body.users[idx];
      const rawId = cleanStr(u.id, 40);
      const id = rawId || (idx === 0 ? 'default' : `u_${crypto.randomBytes(3).toString('hex')}`);
      const name = cleanStr(u.name, 50) || (id === 'default' ? 'メインユーザー' : `ユーザー${idx + 1}`);
      const prevUser = existingMap.get(id);
      const rawPw = String(u.password ?? '').trim();

      if (!prevUser && rawPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `新規ユーザー「${name}」のパスワードは${MIN_PASSWORD_LENGTH}文字以上で必須入力です` });
      if (rawPw.length > 0 && rawPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `ユーザー「${name}」のパスワードは${MIN_PASSWORD_LENGTH}文字以上にしてください` });
      if (rawPw.length > 0 && isPasswordReused(`user:${id}`, rawPw, prevUser?.passwordHash)) return res.status(400).json({ error: `ユーザー「${name}」は直近${PASSWORD_HISTORY_LIMIT}回に使用したパスワードを再利用できません` });

      let passwordHash;
      if (rawPw.length > 0) {
        passwordHash = hashPassword(rawPw);
        if (prevUser) bumpedUserIds.add(id);
      } else {
        passwordHash = prevUser ? prevUser.passwordHash : hashPassword(ENV_APP_PASSWORD);
      }

      sanitized.push({ id, name, password: passwordHash, passwordHash, tokenVersion: prevUser ? prevUser.tokenVersion : 1, newPlainPw: rawPw.length > 0 ? rawPw : '' });
    }

    if (!sanitized.some((u) => u.id === 'default')) sanitized[0] = { ...sanitized[0], id: 'default' };

    const keepIds = new Set(sanitized.map((u) => u.id));
    for (const oldU of existingList) {
      if (!keepIds.has(oldU.id) && oldU.id !== 'default') {
        db.prepare('DELETE FROM user_profiles WHERE user_id = ?').run(oldU.id);
        db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(oldU.id);
        db.prepare('DELETE FROM upload_owners WHERE user_id = ?').run(oldU.id);
        db.prepare('DELETE FROM settled_card_bills WHERE user_id = ?').run(oldU.id);
        db.prepare('DELETE FROM split_settlements WHERE user_id = ?').run(oldU.id);
        db.prepare('DELETE FROM password_history WHERE scope_key = ?').run(`user:${oldU.id}`);
        writeAuditLog(req, 'USER_DELETED', `ユーザー「${oldU.name}」(${oldU.id}) を削除`);
      }
    }

    updates.users = sanitized.map(({ id, name, password }) => ({ id, name, password }));
    upsertUserProfiles(sanitized, bumpedUserIds);
    for (const u of sanitized) { if (u.newPlainPw) recordPasswordHistory(`user:${u.id}`, u.passwordHash); }
  }

  if (typeof body.adminUsername === 'string' && body.adminUsername.trim().length > 0) updates.adminUsername = cleanStr(body.adminUsername, 50);
  Object.assign(updates, sanitizeUserPrefsPayload(body, null));

  if (body.ocrEngine === 'transformers' || body.ocrEngine === 'tesseract') updates.ocrEngine = body.ocrEngine;
  if (body.ocrMaxSide !== undefined) updates.ocrMaxSide = clampInt(body.ocrMaxSide, 480, 2400, 1260);
  if (typeof body.ocrAutoRun === 'boolean') updates.ocrAutoRun = body.ocrAutoRun;

  const currentSettings = getAppSettings();
  if (typeof body.newAdminPassword === 'string' && body.newAdminPassword.trim().length > 0) {
    const nextAdminPw = body.newAdminPassword.trim();
    if (nextAdminPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `管理パスワードは${MIN_PASSWORD_LENGTH}文字以上にしてください` });
    if (isPasswordReused('admin', nextAdminPw, currentSettings.adminPassword)) return res.status(400).json({ error: `管理パスワードは直近${PASSWORD_HISTORY_LIMIT}回に使用したものを再利用できません` });
    const nextAdminHash = hashPassword(nextAdminPw);
    updates.adminPassword = nextAdminHash;
    recordPasswordHistory('admin', nextAdminHash);
  }

  saveAppSettings({ ...currentSettings, ...updates });
  const changedKeys = Object.keys(updates).map((k) => (k.toLowerCase().includes('password') ? `${k}(変更)` : k));
  writeAuditLog(req, 'SETTINGS_UPDATE', `設定変更: ${changedKeys.join(', ')}`);

  if (updates.adminPassword || updates.adminUsername) {
    const nextAdminTok = getAdminToken();
    res.setHeader('Set-Cookie', [
      buildCookie(req, 'rm_admin', nextAdminTok, 86400, true),
      buildCookie(req, 'rm_csrf', deriveCsrfToken(nextAdminTok), 86400, false)
    ]);
  }

  broadcastUpdate('settings');
  res.json({ ok: true });
});

app.post('/api/admin/merge-stores', requireAdmin, (req, res) => {
  const fromStore = cleanStr(req.body?.fromStore, 80), toStore = cleanStr(req.body?.toStore, 80);
  if (!fromStore || !toStore || fromStore === toStore) return res.status(400).json({ error: '統合元と統合先の店舗名を正しく指定してください' });
  const info = db.prepare('UPDATE receipts SET store = ? WHERE store = ?').run(toStore, fromStore);
  writeAuditLog(req, 'STORE_MERGE', `「${fromStore}」→「${toStore}」(${info.changes}件)`);
  broadcastUpdate('receipts');
  res.json({ ok: true, updated: info.changes });
});

app.post('/api/admin/merge-items', requireAdmin, (req, res) => {
  const fromName = cleanStr(req.body?.fromName, 100), toName = cleanStr(req.body?.toName, 100);
  if (!fromName || !toName || fromName === toName) return res.status(400).json({ error: '統合元と統合先の商品名を正しく指定してください' });
  const info = db.prepare('UPDATE items SET name = ? WHERE name = ?').run(toName, fromName);
  db.prepare('UPDATE shopping_list SET name = ? WHERE name = ?').run(toName, fromName);
  db.prepare('UPDATE barcode_master SET name = ? WHERE name = ?').run(toName, fromName);
  db.prepare('UPDATE stock_items SET name = ? WHERE name = ?').run(toName, fromName);
  writeAuditLog(req, 'ITEM_MERGE', `「${fromName}」→「${toName}」(${info.changes}件)`);
  broadcastUpdate('all');
  res.json({ ok: true, updated: info.changes });
});

app.post('/api/admin/cleanup-images', requireAdmin, (req, res) => {
  const usedPaths = new Set(db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path)));
  const uploadFiles = fs.readdirSync(UPLOAD_DIR);
  let deleted = 0;
  for (const f of uploadFiles) {
    if (!usedPaths.has(f)) { fs.unlinkSync(path.join(UPLOAD_DIR, f)); db.prepare('DELETE FROM upload_owners WHERE filename = ?').run(f); deleted++; }
  }
  writeAuditLog(req, 'IMAGE_CLEANUP', `未使用画像 ${deleted}件を削除`);
  res.json({ ok: true, deleted });
});

// --- 立替精算 精算済記録 API ---
app.get('/api/settlements', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM split_settlements WHERE user_id = ? ORDER BY settled_date DESC, created_at DESC').all(userId);
  res.json(rows);
});

app.post('/api/settlements', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const settledDate = isValidDateStr(req.body?.settledDate) ? req.body.settledDate : getTodayJST();
  const memo = cleanStr(req.body?.memo || '精算完了', 150);
  const id = `settle_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO split_settlements (id, user_id, settled_date, memo) VALUES (?, ?, ?, ?)').run(id, userId, settledDate, memo);
  writeAuditLog(req, 'SPLIT_SETTLEMENT_CREATE', `[${userId}] 精算日=${settledDate} ${memo}`);
  broadcastUpdate('all', userId);
  res.status(201).json({ ok: true, id });
});

app.delete('/api/settlements/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM split_settlements WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

// --- 日用品・常備品ストック在庫 API ---
app.get('/api/stocks', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare("SELECT * FROM stock_items WHERE user_id = ? ORDER BY CASE level WHEN 'empty' THEN 1 WHEN 'low' THEN 2 ELSE 3 END, updated_at DESC").all(userId));
});

app.post('/api/stocks', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { name, category = '日用品', storage = '常温', level = 'full', note = '' } = req.body || {};
  const cleanName = cleanStr(name, 80);
  if (!cleanName) return res.status(400).json({ error: '商品名を入力してください' });
  const validLevel = ['full', 'low', 'empty'].includes(level) ? level : 'full';
  const id = `stk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO stock_items (id, user_id, name, category, storage, level, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)')
    .run(id, userId, cleanName, cleanStr(category, 30) || '日用品', cleanStr(storage, 20) || '常温', validLevel, cleanStr(note, 150));
  broadcastUpdate('stocks', userId);
  res.status(201).json({ id });
});

app.patch('/api/stocks/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { level, note } = req.body || {};
  if (level && ['full', 'low', 'empty'].includes(level)) db.prepare('UPDATE stock_items SET level = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(level, req.params.id, userId);
  if (note !== undefined) db.prepare('UPDATE stock_items SET note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(cleanStr(note, 150), req.params.id, userId);
  broadcastUpdate('stocks', userId);
  res.json({ ok: true });
});

app.delete('/api/stocks/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM stock_items WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('stocks', userId);
  res.json({ ok: true });
});

// --- 貯金目標 API ---
app.get('/api/goals', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM savings_goals WHERE user_id = ? ORDER BY created_at DESC').all(userId));
});

app.post('/api/goals', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, targetAmount, savedAmount = 0, deadline = '', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 60), tAmt = clampInt(targetAmount, 0, 1000000000, 0);
  if (!cleanTitle || tAmt <= 0) return res.status(400).json({ error: '目標名と目標金額（1円以上）を入力してください' });
  const cleanDeadline = deadline && isValidDateStr(deadline) ? deadline : '';
  const id = `goal_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO savings_goals (id, user_id, title, target_amount, saved_amount, deadline, memo) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, cleanTitle, tAmt, clampInt(savedAmount, 0, 1000000000, 0), cleanDeadline, cleanStr(memo, 200));
  broadcastUpdate('goals', userId);
  res.status(201).json({ id });
});

app.patch('/api/goals/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { addAmount, savedAmount } = req.body || {};
  const row = db.prepare('SELECT saved_amount FROM savings_goals WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (!row) return res.status(404).json({ error: '目標が見つかりません' });
  let nextSaved = Number(row.saved_amount) || 0;
  if (typeof addAmount === 'number' && Number.isFinite(addAmount)) nextSaved = clampInt(nextSaved + Math.round(addAmount), 0, 1000000000, nextSaved);
  else if (savedAmount !== undefined) nextSaved = clampInt(savedAmount, 0, 1000000000, nextSaved);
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

// --- カード引落済消込 API ---
app.get('/api/card-bills/settled', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM settled_card_bills WHERE user_id = ? ORDER BY pay_date DESC, settled_at DESC').all(userId));
});

app.post('/api/card-bills/settle', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const method = cleanStr(req.body?.method, 40), payDate = cleanStr(req.body?.payDate, 10), amount = clampInt(req.body?.amount, 0, 1000000000, 0);
  if (!method || !isValidDateStr(payDate)) return res.status(400).json({ error: '支払方法と引落日を正しく指定してください' });
  const id = `sb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO settled_card_bills (id, user_id, method, pay_date, amount, settled_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').run(id, userId, method, payDate, amount);
  writeAuditLog(req, 'CARD_BILL_SETTLED', `[${userId}] ${method} (${payDate}) ${amount}円`);
  broadcastUpdate('all', userId);
  res.status(201).json({ ok: true, id });
});

app.delete('/api/card-bills/settled/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM settled_card_bills WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

// --- 収入管理 API ---
app.get('/api/incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM incomes WHERE user_id = ? ORDER BY date DESC, created_at DESC').all(userId));
});

app.post('/api/incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { date, title, category = '給与・バイト', amount, receiver = '自分', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 1000000000, 0);
  if (!isValidDateStr(date) || !cleanTitle || numAmount <= 0) return res.status(400).json({ error: '日付・項目名・金額（1円以上）を正しく入力してください' });
  const id = `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, userId, date, cleanTitle, cleanStr(category, 30) || '給与・バイト', numAmount, cleanStr(receiver, 30) || '自分', cleanStr(memo, 200));
  writeAuditLog(req, 'INCOME_CREATE', `[${userId}] ${date} ${cleanTitle} +¥${numAmount}`);
  broadcastUpdate('incomes', userId);
  res.status(201).json({ id });
});

app.put('/api/incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { id } = req.params;
  const { date, title, category = '給与・バイト', amount, receiver = '自分', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 1000000000, 0);
  if (!isValidDateStr(date) || !cleanTitle || numAmount <= 0) return res.status(400).json({ error: '入力内容が不正です' });
  const info = db.prepare('UPDATE incomes SET date = ?, title = ?, category = ?, amount = ?, receiver = ?, memo = ? WHERE id = ? AND user_id = ?')
    .run(date, cleanTitle, cleanStr(category, 30) || '給与・バイト', numAmount, cleanStr(receiver, 30) || '自分', cleanStr(memo, 200), id, userId);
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
app.get('/api/barcodes', requireAuth, (req, res) => { res.json(db.prepare('SELECT * FROM barcode_master ORDER BY updated_at DESC').all()); });

app.get('/api/barcodes/:code', requireAuth, (req, res) => {
  const code = cleanStr(req.params.code, 32);
  const row = db.prepare('SELECT * FROM barcode_master WHERE jan_code = ?').get(code);
  if (!row) return res.json({ found: false, janCode: code });
  res.json({ found: true, janCode: row.jan_code, name: row.name, unitPrice: row.unit_price, taxMode: row.tax_mode, category: row.category, storage: row.storage, shelfDays: row.shelf_days });
});

app.post('/api/barcodes', requireAdmin, (req, res) => {
  const { janCode, name, unitPrice = 0, taxMode = 'inc', category = 'その他', storage = '冷蔵', shelfDays = null } = req.body || {};
  const code = cleanStr(janCode, 32), cleanName = cleanStr(name, 80);
  if (!code || !cleanName) return res.status(400).json({ error: 'JANコードと商品名は必須です' });
  const priceNum = clampInt(unitPrice, 0, 10000000, 0);
  const validTax = ['inc', 'ex8', 'ex10'].includes(taxMode) ? taxMode : 'inc';
  const shelfNum = shelfDays === '' || shelfDays === null || shelfDays === undefined || isNaN(Number(shelfDays)) ? null : clampInt(shelfDays, 0, 3650, 0);
  db.prepare(`
    INSERT INTO barcode_master (jan_code, name, unit_price, tax_mode, category, storage, shelf_days, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(jan_code) DO UPDATE SET name = excluded.name, unit_price = excluded.unit_price, tax_mode = excluded.tax_mode, category = excluded.category, storage = excluded.storage, shelf_days = excluded.shelf_days, updated_at = CURRENT_TIMESTAMP
  `).run(code, cleanName, priceNum, validTax, cleanStr(category, 30) || 'その他', cleanStr(storage, 20) || '冷蔵', shelfNum);
  writeAuditLog(req, 'BARCODE_UPSERT', `JAN:${code} ${cleanName} ¥${priceNum}`);
  broadcastUpdate('barcodes');
  res.status(201).json({ ok: true, janCode: code });
});

app.delete('/api/barcodes/:code', requireAdmin, (req, res) => {
  const code = cleanStr(req.params.code, 32);
  db.prepare('DELETE FROM barcode_master WHERE jan_code = ?').run(code);
  writeAuditLog(req, 'BARCODE_DELETE', `JAN:${code}`);
  broadcastUpdate('barcodes');
  res.json({ ok: true });
});

// --- 固定費・定期収入 API ---
app.get('/api/recurring', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM recurring_expenses WHERE user_id = ? ORDER BY day_of_month ASC').all(userId).map((r) => ({ ...r, active: Boolean(r.active) })));
});

app.post('/api/recurring', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, store, amount, dayOfMonth = 1, payer = '自分', paymentMethod = 'クレジットカード', category = '固定費・サブスク' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 100000000, 0);
  if (!cleanTitle || numAmount <= 0) return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  const id = `rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, dom = clampInt(dayOfMonth, 1, 31, 1);
  db.prepare('INSERT INTO recurring_expenses (id, user_id, title, store, amount, day_of_month, payer, payment_method, category, active, last_posted_ym) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, \'\')')
    .run(id, userId, cleanTitle, cleanStr(store || cleanTitle, 80), numAmount, dom, cleanStr(payer, 30) || '自分', cleanStr(paymentMethod, 30) || 'クレジットカード', cleanStr(category, 30) || '固定費・サブスク');
  writeAuditLog(req, 'RECURRING_CREATE', `[${userId}] 毎月${dom}日 ${cleanTitle} ¥${numAmount}`);
  broadcastUpdate('recurring', userId);
  res.status(201).json({ id });
});

app.put('/api/recurring/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, store, amount, dayOfMonth, payer, paymentMethod, category } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 100000000, 0);
  if (!cleanTitle || numAmount <= 0) return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  const dom = clampInt(dayOfMonth, 1, 31, 1);
  const info = db.prepare('UPDATE recurring_expenses SET title = ?, store = ?, amount = ?, day_of_month = ?, payer = ?, payment_method = ?, category = ? WHERE id = ? AND user_id = ?')
    .run(cleanTitle, cleanStr(store || cleanTitle, 80), numAmount, dom, cleanStr(payer, 30) || '自分', cleanStr(paymentMethod, 30) || 'クレジットカード', cleanStr(category, 30) || '固定費・サブスク', req.params.id, userId);
  if (info.changes === 0) return res.status(404).json({ error: '対象の固定費が見つかりません' });
  writeAuditLog(req, 'RECURRING_UPDATE', `[${userId}] 毎月${dom}日 ${cleanTitle} ¥${numAmount}`);
  broadcastUpdate('recurring', userId);
  res.json({ ok: true });
});

app.patch('/api/recurring/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  if (typeof req.body?.active === 'boolean') {
    db.prepare('UPDATE recurring_expenses SET active = ? WHERE id = ? AND user_id = ?').run(req.body.active ? 1 : 0, req.params.id, userId);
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
  const today = getTodayJST(), ym = today.slice(0, 7), [yNum, mNum] = ym.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate(), currentDay = Number(today.slice(8, 10));
  const rules = targetUserId ? db.prepare('SELECT * FROM recurring_expenses WHERE active = 1 AND user_id = ?').all(targetUserId) : db.prepare('SELECT * FROM recurring_expenses WHERE active = 1').all();
  let postedCount = 0;
  for (const r of rules) {
    if (r.last_posted_ym === ym) continue;
    const targetDay = Math.min(lastDayOfMonth, Math.max(1, Number(r.day_of_month) || 1));
    if (!forceNow && currentDay < targetDay) continue;
    insertReceiptTx({
      id: `r_auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      userId: r.user_id || 'default', date: `${ym}-${String(targetDay).padStart(2, '0')}`,
      store: r.store || r.title, payer: r.payer || '自分', paymentMethod: r.payment_method || 'クレジットカード',
      overallDiscount: 0, overallDiscountReason: '', taxType: '内税', manualTotal: r.amount,
      memo: '【固定費自動計上】', imagePath: '', isDraft: false,
      items: [{ name: r.title, unitPrice: r.amount, qty: 1, remainingQty: 0, taxMode: 'inc', discountVal: 0, discountType: 'yen', category: r.category || '固定費・サブスク', storage: '常温', expiryDate: '', status: 'consumed' }]
    });
    db.prepare('UPDATE recurring_expenses SET last_posted_ym = ? WHERE id = ?').run(ym, r.id);
    postedCount++;
  }
  if (postedCount > 0) broadcastUpdate('all', targetUserId);
  return postedCount;
}

app.post('/api/recurring/run', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const count = processRecurringExpenses(true, userId), incCount = processRecurringIncomes(true, userId);
  writeAuditLog(req, 'RECURRING_RUN', `[${userId}] 手動反映 固定費=${count}件 / 定期収入=${incCount}件`);
  res.json({ ok: true, count: count + incCount, expenseCount: count, incomeCount: incCount });
});

app.get('/api/recurring-incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM recurring_incomes WHERE user_id = ? ORDER BY day_of_month ASC').all(userId).map((r) => ({ ...r, active: Boolean(r.active) })));
});

app.post('/api/recurring-incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, category = '給与・バイト', amount, dayOfMonth = 25, receiver = '自分', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 1000000000, 0);
  if (!cleanTitle || numAmount <= 0) return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  const id = `rinc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, dom = clampInt(dayOfMonth, 1, 31, 25);
  db.prepare('INSERT INTO recurring_incomes (id, user_id, title, category, amount, day_of_month, receiver, memo, active, last_posted_ym) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, \'\')')
    .run(id, userId, cleanTitle, cleanStr(category, 30) || '給与・バイト', numAmount, dom, cleanStr(receiver, 30) || '自分', cleanStr(memo, 200));
  writeAuditLog(req, 'RECURRING_INCOME_CREATE', `[${userId}] 毎月${dom}日 ${cleanTitle} +¥${numAmount}`);
  broadcastUpdate('recurring_incomes', userId);
  res.status(201).json({ id });
});

app.put('/api/recurring-incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, category, amount, dayOfMonth, receiver, memo } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 1000000000, 0);
  if (!cleanTitle || numAmount <= 0) return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  const dom = clampInt(dayOfMonth, 1, 31, 25);
  const info = db.prepare('UPDATE recurring_incomes SET title = ?, category = ?, amount = ?, day_of_month = ?, receiver = ?, memo = ? WHERE id = ? AND user_id = ?')
    .run(cleanTitle, cleanStr(category, 30) || '給与・バイト', numAmount, dom, cleanStr(receiver, 30) || '自分', cleanStr(memo, 200), req.params.id, userId);
  if (info.changes === 0) return res.status(404).json({ error: '対象の定期収入が見つかりません' });
  writeAuditLog(req, 'RECURRING_INCOME_UPDATE', `[${userId}] 毎月${dom}日 ${cleanTitle} +¥${numAmount}`);
  broadcastUpdate('recurring_incomes', userId);
  res.json({ ok: true });
});

app.patch('/api/recurring-incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  if (typeof req.body?.active === 'boolean') {
    db.prepare('UPDATE recurring_incomes SET active = ? WHERE id = ? AND user_id = ?').run(req.body.active ? 1 : 0, req.params.id, userId);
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
  const today = getTodayJST(), ym = today.slice(0, 7), [yNum, mNum] = ym.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate(), currentDay = Number(today.slice(8, 10));
  const rules = targetUserId ? db.prepare('SELECT * FROM recurring_incomes WHERE active = 1 AND user_id = ?').all(targetUserId) : db.prepare('SELECT * FROM recurring_incomes WHERE active = 1').all();
  let postedCount = 0;
  for (const r of rules) {
    if (r.last_posted_ym === ym) continue;
    const targetDay = Math.min(lastDayOfMonth, Math.max(1, Number(r.day_of_month) || 1));
    if (!forceNow && currentDay < targetDay) continue;
    db.prepare('INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`inc_auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, r.user_id || 'default', `${ym}-${String(targetDay).padStart(2, '0')}`, r.title, r.category || '給与・バイト', Number(r.amount) || 0, r.receiver || '自分', r.memo || '【定期収入自動計上】');
    db.prepare('UPDATE recurring_incomes SET last_posted_ym = ? WHERE id = ?').run(ym, r.id);
    postedCount++;
  }
  if (postedCount > 0) broadcastUpdate('all', targetUserId);
  return postedCount;
}