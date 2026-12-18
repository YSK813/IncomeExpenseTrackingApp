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
  preloadOcrEngine,
  configureModelRuntime,
  FREE_MODEL_CATALOG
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
const BACKUP_MIRROR_DIR = (process.env.BACKUP_MIRROR_DIR || '').trim()
  ? path.resolve(process.env.BACKUP_MIRROR_DIR.trim())
  : '';
const COOKIE_SECURE_MODE = (process.env.COOKIE_SECURE || 'auto').trim().toLowerCase();
const SESSION_MAX_AGE_SEC = Math.max(300, Math.min(31536000, Number(process.env.SESSION_MAX_AGE_SEC) || 2592000));
const MIN_PASSWORD_LENGTH = Math.max(4, Math.min(128, Number(process.env.MIN_PASSWORD_LENGTH) || 8));
const PASSWORD_HISTORY_LIMIT = Math.max(0, Math.min(10, Number(process.env.PASSWORD_HISTORY_LIMIT) || 3));
const AUDIT_LOG_RETENTION_DAYS = Math.max(0, Math.min(3650, Number(process.env.AUDIT_LOG_RETENTION_DAYS) || 90));
const UPLOAD_RETENTION_DAYS = Math.max(0, Math.min(3650, Number(process.env.UPLOAD_RETENTION_DAYS) || 0));
const OCR_TIMEOUT_MS = Math.max(5000, Math.min(600000, Number(process.env.OCR_TIMEOUT_MS) || 120000));
const SECURITY_PROFILE = (process.env.SECURITY_PROFILE || 'lan').trim().toLowerCase() === 'public' ? 'public' : 'lan';
const NIGHT_LOCK_START_HOUR = Math.max(0, Math.min(23, Number(process.env.NIGHT_LOCK_START_HOUR) || 0));
const NIGHT_LOCK_END_HOUR = Math.max(0, Math.min(23, Number(process.env.NIGHT_LOCK_END_HOUR) || 0));
const REQUIRE_JP_COUNTRY_HEADER = (process.env.REQUIRE_JP_COUNTRY || 'false').trim().toLowerCase() === 'true';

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

// サーバー側ファイル保存時暗号化（#14）と機微メモ暗号化（#15）用の鍵導出
const FILE_ENC_SECRET = (process.env.FILE_ENCRYPTION_KEY || '').trim();
const FIELD_ENC_SECRET = (process.env.FIELD_ENCRYPTION_KEY || '').trim();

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
    reward_points INTEGER DEFAULT 0,
    tax_type TEXT DEFAULT '内税',
    tax8_base INTEGER,
    tax8_amount INTEGER,
    tax10_base INTEGER,
    tax10_amount INTEGER,
    manual_total INTEGER,
    warranty_until TEXT DEFAULT '',
    serial_number TEXT DEFAULT '',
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
    priority TEXT DEFAULT 'normal',
    planned_date TEXT DEFAULT '',
    assignee TEXT DEFAULT '',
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

  CREATE TABLE IF NOT EXISTS wallets (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    name TEXT NOT NULL,
    kind TEXT DEFAULT '現金',
    balance INTEGER DEFAULT 0,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    name TEXT NOT NULL,
    amount INTEGER NOT NULL,
    cycle TEXT DEFAULT 'monthly',
    next_billing_date TEXT DEFAULT '',
    payment_method TEXT DEFAULT 'クレジットカード',
    memo TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS calendar_notes (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    date TEXT NOT NULL,
    title TEXT NOT NULL,
    kind TEXT DEFAULT '予定',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS deleted_trash (
    id TEXT PRIMARY KEY,
    user_id TEXT DEFAULT 'default',
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    deleted_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS active_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    ip TEXT DEFAULT '',
    device_label TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT DEFAULT CURRENT_TIMESTAMP,
    revoked INTEGER DEFAULT 0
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
    from_payer TEXT DEFAULT '',
    to_payer TEXT DEFAULT '',
    amount INTEGER DEFAULT 0,
    memo TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    ip TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT DEFAULT '',
    chain_hash TEXT DEFAULT ''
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
  CREATE INDEX IF NOT EXISTS idx_wallets_user ON wallets(user_id);
  CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id);
  CREATE INDEX IF NOT EXISTS idx_cal_notes_user_date ON calendar_notes(user_id, date);
  CREATE INDEX IF NOT EXISTS idx_trash_user ON deleted_trash(user_id, deleted_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON active_sessions(user_id, revoked);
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
  ['reward_points', 'INTEGER DEFAULT 0'],
  ['tax_type', "TEXT DEFAULT '内税'"],
  ['tax8_base', 'INTEGER'],
  ['tax8_amount', 'INTEGER'],
  ['tax10_base', 'INTEGER'],
  ['tax10_amount', 'INTEGER'],
  ['warranty_until', "TEXT DEFAULT ''"],
  ['serial_number', "TEXT DEFAULT ''"],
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
  ['target_price', 'INTEGER'],
  ['priority', "TEXT DEFAULT 'normal'"],
  ['planned_date', "TEXT DEFAULT ''"],
  ['assignee', "TEXT DEFAULT ''"]
]);
ensureColumns('split_settlements', [
  ['from_payer', "TEXT DEFAULT ''"],
  ['to_payer', "TEXT DEFAULT ''"],
  ['amount', 'INTEGER DEFAULT 0']
]);
ensureColumns('audit_logs', [['chain_hash', "TEXT DEFAULT ''"]]);
ensureColumns('incomes', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('stock_items', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('savings_goals', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('recurring_expenses', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('recurring_incomes', [['user_id', "TEXT DEFAULT 'default'"]]);
ensureColumns('user_settings', [['settings_json', "TEXT DEFAULT '{}'"], ['value_json', "TEXT DEFAULT '{}'"]]);
ensureColumns('user_profiles', [['token_version', 'INTEGER DEFAULT 1']]);

ensureColumns('receipts', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('incomes', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('shopping_list', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('stock_items', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('savings_goals', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('wallets', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('subscriptions', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('calendar_notes', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);
ensureColumns('split_settlements', [['created_at', "TEXT DEFAULT '2026-01-01 00:00:00'"]]);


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
  CREATE INDEX IF NOT EXISTS idx_receipts_user_date ON receipts(user_id, date DESC, created_at DESC);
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

const COMMON_WEAK_PASSWORDS = new Set([
  '1234', '0000', '1111', '123456', '12345678', '123456789', '1234567890',
  'password', 'password123', 'admin', 'admin123', 'admin1234', 'qwerty', 'letmein', 'welcome'
]);

function isWeakCommonPassword(plainPw) {
  const clean = String(plainPw || '').trim().toLowerCase();
  if (!clean) return true;
  if (COMMON_WEAK_PASSWORDS.has(clean)) return true;
  if (/^(.)\1+$/.test(clean)) return true;
  if (/^(01234567|12345678|23456789|98765432|87654321|abcdefg|qwertyui)$/.test(clean)) return true;
  return false;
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

function computeAuditChainHash(prevHash, timestamp, ip, action, detail) {
  return crypto.createHash('sha256').update(`${prevHash}|${timestamp}|${ip}|${action}|${detail}`).digest('hex');
}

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
    const ts = getNowJSTStr();
    const cleanAct = cleanStr(action, 60);
    const cleanDet = sanitizeAuditDetail(detail);
    const lastRow = db.prepare('SELECT chain_hash FROM audit_logs ORDER BY id DESC LIMIT 1').get();
    const prevHash = (lastRow && lastRow.chain_hash) ? lastRow.chain_hash : 'GENESIS';
    const chainHash = computeAuditChainHash(prevHash, ts, ip, cleanAct, cleanDet);
    db.prepare('INSERT INTO audit_logs (timestamp, ip, action, detail, chain_hash) VALUES (?, ?, ?, ?, ?)').run(ts, ip, cleanAct, cleanDet, chainHash);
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

// --- TOTP 2段階認証ヘルパー ---
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/, '').replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const bytes = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function generateTotpCode(secretBase32, counter) {
  const keyBuf = base32Decode(secretBase32);
  if (keyBuf.length === 0) return '';
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter), 0);
  const hmac = crypto.createHmac('sha1', keyBuf).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(codeInt % 1000000).padStart(6, '0');
}

function verifyTotpCode(secretBase32, codeInput) {
  const codeClean = String(codeInput || '').replace(/\D/g, '');
  if (!secretBase32 || codeClean.length !== 6) return false;
  const nowCounter = Math.floor(Date.now() / 1000 / 30);
  for (let drift = -1; drift <= 1; drift++) {
    const candidate = generateTotpCode(secretBase32, nowCounter + drift);
    if (candidate && safeEqualHex(candidate, codeClean)) return true;
  }
  return false;
}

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
  totpEnabled: false,
  totpSecret: '',
  adminUsername: ENV_ADMIN_USERNAME,
  adminPassword: ENV_ADMIN_PASSWORD,
  adminPwChangedAt: '',
  sessionSecret: '',
  users: [{ id: 'default', name: 'メインユーザー', role: 'member', suspended: false, pwChangedAt: '', password: ENV_APP_PASSWORD }],
  ...DEFAULT_USER_PREFS,
  ocrEngine: 'transformers',
  ocrModelId: FREE_MODEL_CATALOG[0].id,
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
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  if (merged.ocrModelId) configureModelRuntime({ modelId: merged.ocrModelId });
  return merged;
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

// --- 保存時暗号化ヘルパー（#14 画像ファイル / #15 機微フィールド） ---
function getDerivedEncKey(explicitSecret, purpose) {
  const seed = explicitSecret || SESSION_SECRET;
  return crypto.scryptSync(seed, `rm-${purpose}-v1`, 32);
}

function encryptDataBuffer(plainBuf, purpose = 'file') {
  const key = getDerivedEncKey(purpose === 'field' ? FIELD_ENC_SECRET : FILE_ENC_SECRET, purpose);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  return Buffer.concat([Buffer.from('RMENC101', 'ascii'), iv, cipher.getAuthTag(), enc]);
}

function decryptDataBuffer(buf, purpose = 'file') {
  if (!Buffer.isBuffer(buf) || buf.length < 28) return buf;
  if (buf.subarray(0, 8).toString('ascii') !== 'RMENC101') return buf;
  const iv = buf.subarray(8, 20);
  const authTag = buf.subarray(20, 36);
  const cipherText = buf.subarray(36);
  const key = getDerivedEncKey(purpose === 'field' ? FIELD_ENC_SECRET : FILE_ENC_SECRET, purpose);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(cipherText), decipher.final()]);
}

function encryptFieldText(plainText) {
  const str = String(plainText ?? '');
  if (!str || !FIELD_ENC_SECRET) return str;
  if (str.startsWith('encv1:')) return str;
  const packed = encryptDataBuffer(Buffer.from(str, 'utf8'), 'field');
  return `encv1:${packed.toString('base64')}`;
}

function decryptFieldText(storedText) {
  const str = String(storedText ?? '');
  if (!str.startsWith('encv1:')) return str;
  try {
    const raw = Buffer.from(str.slice(6), 'base64');
    return decryptDataBuffer(raw, 'field').toString('utf8');
  } catch {
    return str;
  }
}

function readStoredUploadBuffer(fullPath) {
  const raw = fs.readFileSync(fullPath);
  if (raw.subarray(0, 8).toString('ascii') === 'RMENC101') {
    return decryptDataBuffer(raw, 'file');
  }
  return raw;
}

function writeStoredUploadFile(fullPath, plainBuf) {
  const outBuf = FILE_ENC_SECRET ? encryptDataBuffer(plainBuf, 'file') : plainBuf;
  fs.writeFileSync(fullPath, outBuf);
  hardenFilePermissions(fullPath);
}

// --- ジオフェンシング＆時間帯アクセス制限（#10） ---
function isPrivateOrLoopbackIp(ip) {
  const clean = String(ip || '').trim().replace(/^::ffff:/, '');
  if (clean === '127.0.0.1' || clean === '::1' || clean === 'localhost') return true;
  if (/^10\./.test(clean) || /^192\.168\./.test(clean)) return true;
  const m172 = clean.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function isWithinNightLockWindow(hourJst) {
  if (NIGHT_LOCK_START_HOUR === NIGHT_LOCK_END_HOUR) return false;
  if (NIGHT_LOCK_START_HOUR < NIGHT_LOCK_END_HOUR) {
    return hourJst >= NIGHT_LOCK_START_HOUR && hourJst < NIGHT_LOCK_END_HOUR;
  }
  return hourJst >= NIGHT_LOCK_START_HOUR || hourJst < NIGHT_LOCK_END_HOUR;
}

function getUsersList() {
  const s = getAppSettings();
  const baseList = Array.isArray(s.users) && s.users.length > 0
    ? s.users.map((u, idx) => ({
        id: cleanStr(u.id, 40) || (idx === 0 ? 'default' : `u_${idx}`),
        name: cleanStr(u.name, 50) || `ユーザー${idx + 1}`,
        role: u.role === 'readonly' ? 'readonly' : 'member',
        suspended: Boolean(u.suspended),
        pwChangedAt: cleanStr(u.pwChangedAt || '', 20),
        password: String(u.password || '').trim()
      }))
    : [{ id: 'default', name: 'メインユーザー', role: 'member', suspended: false, pwChangedAt: '', password: ENV_APP_PASSWORD }];
  const profileRows = db.prepare('SELECT user_id, display_name, password_hash, token_version FROM user_profiles').all();
  const profileMap = new Map(profileRows.map((p) => [p.user_id, p]));
  return baseList.map((u) => {
    const prof = profileMap.get(u.id);
    return {
      id: u.id,
      name: prof && prof.display_name ? prof.display_name : u.name,
      role: u.role || 'member',
      suspended: Boolean(u.suspended),
      pwChangedAt: u.pwChangedAt || '',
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
  try { db.prepare('UPDATE active_sessions SET revoked = 1').run(); } catch {}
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
    return { ...u, password: hashed, passwordHash: hashed };
  });
  if (usersChanged || db.prepare('SELECT COUNT(*) AS c FROM user_profiles').get().c === 0) {
    updates.users = migratedUsers.map(({ id, name, role, suspended, pwChangedAt, password }) => ({ id, name, role, suspended, pwChangedAt, password }));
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

function verifyAdminReauth(req) {
  const reauthPw = String(req.body?.adminPassword || '');
  if (!reauthPw) return false;
  const s = getAppSettings();
  return verifyPassword(reauthPw, String(s.adminPassword || ENV_ADMIN_PASSWORD));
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

function summarizeDeviceLabel(ua) {
  const s = String(ua || '');
  if (!s) return '不明なブラウザ';
  const osPart = /iPhone|iPad|iOS/i.test(s) ? 'iOS' : /Android/i.test(s) ? 'Android' : /Windows/i.test(s) ? 'Windows' : /Mac OS X/i.test(s) ? 'macOS' : /Linux/i.test(s) ? 'Linux' : 'PC';
  const brPart = /Edg\//i.test(s) ? 'Edge' : /Chrome\//i.test(s) ? 'Chrome' : /Firefox\//i.test(s) ? 'Firefox' : /Safari\//i.test(s) ? 'Safari' : 'Browser';
  return `${osPart} / ${brPart}`;
}

function createSessionRecord(req, userId) {
  const sid = `sid_${Date.now().toString(36)}_${crypto.randomBytes(12).toString('hex')}`;
  const ip = getClientIp(req);
  const label = summarizeDeviceLabel(req.headers['user-agent']);
  const nowStr = getNowJSTStr();
  db.prepare('INSERT INTO active_sessions (id, user_id, ip, device_label, created_at, last_seen_at, revoked) VALUES (?, ?, ?, ?, ?, ?, 0)').run(sid, userId, ip, label, nowStr, nowStr);
  return sid;
}

function isSessionRevoked(sid) {
  if (!sid) return false;
  const row = db.prepare('SELECT revoked FROM active_sessions WHERE id = ?').get(sid);
  if (!row) return false;
  return Boolean(row.revoked);
}

function touchSessionActivity(sid) {
  if (!sid) return;
  try { db.prepare('UPDATE active_sessions SET last_seen_at = ? WHERE id = ? AND revoked = 0').run(getNowJSTStr(), sid); } catch {}
}

function signToken(payload) { return crypto.createHmac('sha256', SESSION_SECRET).update(String(payload)).digest('hex'); }
function getAppAuthToken(user, sid = '') { return signToken(`receipt-app:${user.id}:${user.tokenVersion || 1}:${user.passwordHash}:${sid}`); }
function getAdminToken() { const s = getAppSettings(); return signToken(`receipt-admin:${String(s.adminUsername || ENV_ADMIN_USERNAME)}:${String(s.adminPassword || ENV_ADMIN_PASSWORD)}`); }
function deriveCsrfToken(sessionSig) { return sessionSig ? signToken(`csrf:${sessionSig}`) : ''; }
function shouldUseSecureCookie(req) {
  if (SECURITY_PROFILE === 'public') return true;
  if (COOKIE_SECURE_MODE === 'true') return true;
  if (COOKIE_SECURE_MODE === 'false') return false;
  return Boolean(req && (req.secure || req.headers['x-forwarded-proto'] === 'https'));
}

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
  const sid = String(cookies.rm_sid || '').trim();
  if (sid && isSessionRevoked(sid)) return false;
  const user = getUsersList().find((u) => u.id === String(cookies.rm_user).trim());
  if (!user || !user.passwordHash || user.suspended) return false;
  const validWithSid = sid && safeEqualHex(cookies.rm_auth, getAppAuthToken(user, sid));
  const validLegacy = !sid && safeEqualHex(cookies.rm_auth, getAppAuthToken(user, ''));
  if (!validWithSid && !validLegacy) return false;
  if (sid) touchSessionActivity(sid);
  return true;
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
  const allUsers = getUsersList();
  const curUserObj = allUsers.find((u) => u.id === currentUserId) || allUsers[0];
  const visibleUsers = (authed && adminAuthed) ? allUsers.map(({ id, name, role }) => ({ id, name, role })) : [{ id: curUserObj.id, name: curUserObj.name, role: curUserObj.role }];
  return {
    users: visibleUsers,
    currentUserId,
    currentUserName: curUserObj.name,
    currentUserRole: curUserObj.role || 'member',
    pwChangedAt: curUserObj.pwChangedAt || '',
    minPasswordLength: MIN_PASSWORD_LENGTH,
    weakCredentialsWarning: hasWeakDefaultCredentials(),
    ...uPrefs,
    ocrEngine: s.ocrEngine,
    ocrModelId: s.ocrModelId || FREE_MODEL_CATALOG[0].id,
    modelCatalog: FREE_MODEL_CATALOG,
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

function moveToTrash(userId, kind, payloadObj) {
  try {
    const id = `tr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    db.prepare('INSERT INTO deleted_trash (id, user_id, kind, payload_json, deleted_at) VALUES (?, ?, ?, ?, ?)').run(id, userId, kind, JSON.stringify(payloadObj), getNowJSTStr());
    db.prepare('DELETE FROM deleted_trash WHERE user_id = ? AND id NOT IN (SELECT id FROM deleted_trash WHERE user_id = ? ORDER BY deleted_at DESC LIMIT 100)').run(userId, userId);
  } catch (err) { console.warn('[Trash Warning]', err.message); }
}

app.use((req, res, next) => {
  const ip = getClientIp(req);
  if (ALLOWED_IPS.size > 0 && !ALLOWED_IPS.has(ip)) {
    writeAuditLog(req, 'IP_BLOCKED', `許可外IPからのアクセス拒否: ${ip}`);
    return res.status(403).json({ error: 'アクセスが許可されていないIPアドレスです' });
  }
  if (REQUIRE_JP_COUNTRY_HEADER && !isPrivateOrLoopbackIp(ip)) {
    const country = String(req.headers['cf-ipcountry'] || req.headers['x-country-code'] || '').trim().toUpperCase();
    if (country && country !== 'JP') {
      writeAuditLog(req, 'GEO_BLOCKED', `日本国外アクセス拒否: IP=${ip} Country=${country}`);
      return res.status(403).json({ error: '日本国内からのアクセスのみ許可されています' });
    }
  }
  const jstHour = new Date(Date.now() + 9 * 3600 * 1000).getUTCHours();
  if (isWithinNightLockWindow(jstHour) && !isPrivateOrLoopbackIp(ip)) {
    writeAuditLog(req, 'NIGHT_LOCK_BLOCKED', `夜間ロック時間帯(${jstHour}時JST)の外部アクセス拒否: ${ip}`);
    return res.status(403).json({ error: `夜間ロック時間帯（${NIGHT_LOCK_START_HOUR}時〜${NIGHT_LOCK_END_HOUR}時）のため外部アクセスは制限されています` });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  const scriptSrc = SECURITY_PROFILE === 'public' ? "'self'" : "'self' 'unsafe-inline'";
  const styleSrc = SECURITY_PROFILE === 'public' ? "'self' 'unsafe-inline'" : "'self' 'unsafe-inline'";
  res.setHeader('Content-Security-Policy', `default-src 'self'; script-src ${scriptSrc}; style-src ${styleSrc}; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`);
  if (SECURITY_PROFILE === 'public' || shouldUseSecureCookie(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  }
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

// レシートに紐付いている画像ファイル名の集合（未使用画像判定の共通処理）
function getUsedImageNames() {
  return new Set(db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path)));
}

function cleanupStaleUnlinkedUploads(maxAgeMs = 24 * 3600 * 1000) {
  try {
    const usedNames = getUsedImageNames();
    const cutoff = Date.now() - maxAgeMs;
    const staleRows = db.prepare('SELECT filename FROM upload_owners WHERE created_at < ?').all(cutoff);
    const delOwner = db.prepare('DELETE FROM upload_owners WHERE filename = ?');
    for (const row of staleRows) {
      if (usedNames.has(row.filename)) continue;
      const full = path.join(UPLOAD_DIR, path.basename(row.filename));
      if (fs.existsSync(full)) { try { fs.unlinkSync(full); } catch {} }
      delOwner.run(row.filename);
    }

    if (UPLOAD_RETENTION_DAYS > 0) {
      const retentionMs = UPLOAD_RETENTION_DAYS * 86400 * 1000;
      const now = Date.now();
      const clearImage = db.prepare("UPDATE receipts SET image_path = '' WHERE image_path = ?");
      for (const f of fs.readdirSync(UPLOAD_DIR)) {
        const full = path.join(UPLOAD_DIR, f);
        try {
          const st = fs.statSync(full);
          if (now - st.mtimeMs > retentionMs) {
            fs.unlinkSync(full);
            delOwner.run(f);
            clearImage.run(`/uploads/${f}`);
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

// 静的ファイル配信: テキスト系は gzip 圧縮（更新時刻でメモリキャッシュ）、HTML/sw.js は常に再検証
const PUBLIC_DIR = path.join(__dirname, 'public');
const GZIP_EXT_RE = /\.(html|js|css|json|svg)$/i;
const gzipStaticCache = new Map();
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
  let rel = req.path === '/' ? '/index.html' : req.path;
  if (!GZIP_EXT_RE.test(rel)) return next();
  let full;
  try { full = path.join(PUBLIC_DIR, decodeURIComponent(rel)); } catch { return next(); }
  if (!full.startsWith(PUBLIC_DIR + path.sep)) return next();
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) return next();
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}-gz"`;
    const send = (gz) => {
      res.setHeader('Content-Type', express.static.mime.lookup(full) + (/\.(html|js|css|json|svg)$/i.test(full) ? '; charset=utf-8' : ''));
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      if (req.headers['if-none-match'] === etag) return res.status(304).end();
      res.setHeader('Content-Length', gz.length);
      res.end(req.method === 'HEAD' ? undefined : gz);
    };
    const cached = gzipStaticCache.get(full);
    if (cached && cached.etag === etag) return send(cached.gz);
    fs.readFile(full, (rErr, buf) => {
      if (rErr) return next();
      zlib.gzip(buf, { level: 6 }, (zErr, gz) => {
        if (zErr) return next();
        gzipStaticCache.set(full, { etag, gz });
        send(gz);
      });
    });
  });
});
app.use(express.static(PUBLIC_DIR, {
  setHeaders: (res, filePath) => {
    if (/(index\.html|sw\.js)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  }
}));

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

  try {
    const buf = readStoredUploadBuffer(fullPath);
    const ext = path.extname(safeName).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
    res.setHeader('Content-Type', mime);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Disposition', 'inline');
    res.send(buf);
  } catch {
    res.status(500).json({ error: '画像データの復号・読み込みに失敗しました' });
  }
});

app.get('/api/health', (req, res) => { res.json({ ok: true }); });

// --- 認証・マイログイン履歴・セッション管理 API ---
app.get('/api/auth/status', (req, res) => {
  const s = getAppSettings(), users = getUsersList(), cookies = parseCookies(req);
  const currentUser = users.find((u) => u.id === (cookies.rm_user || 'default')) || users[0];
  res.json({
    authRequired: Boolean(s.requireAppAuth),
    authenticated: isAuthenticated(req) || isAdminAuthenticated(req),
    isAdmin: isAdminAuthenticated(req),
    role: currentUser.role || 'member',
    userId: currentUser.id,
    userName: currentUser.name,
    adminUsername: cleanStr(s.adminUsername || ENV_ADMIN_USERNAME, 50),
    minPasswordLength: MIN_PASSWORD_LENGTH,
    weakCredentialsWarning: hasWeakDefaultCredentials()
  });
});

app.get('/api/user/login-history', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const user = getUsersList().find((u) => u.id === userId);
  const needle1 = user ? `(${user.id})` : `(${userId})`;
  const needle2 = user && user.name ? `「${user.name}」` : '';
  const rows = db.prepare("SELECT id, timestamp, ip, action, detail FROM audit_logs WHERE action IN ('LOGIN_SUCCESS', 'LOGIN_FAIL', 'LOGOUT') ORDER BY id DESC LIMIT 200").all();
  const filtered = rows.filter((r) => {
    const d = String(r.detail || '');
    return d.includes(needle1) || (needle2 && d.includes(needle2));
  }).slice(0, 30);
  res.json(filtered);
});

app.get('/api/user/sessions', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const cookies = parseCookies(req);
  const rows = db.prepare('SELECT id, user_id, ip, device_label, created_at, last_seen_at, revoked FROM active_sessions WHERE user_id = ? AND revoked = 0 ORDER BY last_seen_at DESC LIMIT 30').all(userId);
  res.json(rows.map((r) => ({ ...r, isCurrent: r.id === cookies.rm_sid })));
});

app.delete('/api/user/sessions/:sid', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const sid = cleanStr(req.params.sid, 80);
  if (!sid) return res.status(400).json({ error: 'セッションIDが不正です' });
  db.prepare('UPDATE active_sessions SET revoked = 1 WHERE id = ? AND user_id = ?').run(sid, userId);
  writeAuditLog(req, 'SESSION_REVOKED_SINGLE', `[${userId}] セッション ${sid.slice(0, 12)}... を終了`);
  res.json({ ok: true });
});

app.post('/api/auth/login', authLimiter, (req, res) => {
  const { username, accountName, password } = req.body || {};
  const inputName = cleanStr(username ?? accountName, 60);
  const inputPw = String(password || '');

  const lock = checkLoginLock(req, 'app', inputName);
  if (lock.locked) return res.status(429).json({ error: `試行回数上限に達しました。あと ${lock.remainSec} 秒待ってから再試行してください。` });
  if (!inputName || !inputPw) return res.status(400).json({ error: 'アカウント名とパスワードを入力してください' });

  const matchedUser = findUserByAccountName(inputName);
  if (matchedUser && matchedUser.suspended) {
    writeAuditLog(req, 'LOGIN_SUSPENDED', `凍結アカウント「${matchedUser.name}」(${matchedUser.id}) ログイン拒否`);
    return res.status(403).json({ error: 'このアカウントは一時停止（凍結）されています。管理者にお問い合わせください。' });
  }
  if (matchedUser && matchedUser.passwordHash && verifyPassword(inputPw, matchedUser.passwordHash)) {
    clearLoginFailure(req, 'app', inputName);
    const sid = createSessionRecord(req, matchedUser.id);
    const authToken = getAppAuthToken(matchedUser, sid);
    const csrfToken = deriveCsrfToken(authToken);
    const ip = getClientIp(req);
    const knownIps = new Set(db.prepare('SELECT DISTINCT ip FROM active_sessions WHERE user_id = ? AND ip != ?').all(matchedUser.id, ip).map((x) => x.ip));
    const newIpTag = (!isPrivateOrLoopbackIp(ip) && !knownIps.has(ip)) ? ' [新規外部IP]' : '';
    writeAuditLog(req, 'LOGIN_SUCCESS', `アカウント「${matchedUser.name}」(${matchedUser.id}) ログイン成功${newIpTag}`);
    res.setHeader('Set-Cookie', [
      buildCookie(req, 'rm_auth', authToken, SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_sid', sid, SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_user', encodeURIComponent(matchedUser.id), SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_csrf', csrfToken, SESSION_MAX_AGE_SEC, false)
    ]);
    return res.json({ ok: true, userId: matchedUser.id, userName: matchedUser.name, role: matchedUser.role || 'member', csrfToken });
  }

  const fail = recordLoginFailure(req, 'app', inputName);
  if (fail.lockedNow) return res.status(429).json({ error: `パスワードを${MAX_LOGIN_ATTEMPTS}回連続で間違えたため、5分間ロックされました。` });
  writeAuditLog(req, 'LOGIN_FAIL', `アカウント「${inputName}」ログイン失敗（残り試行回数: ${fail.remainingAttempts}）`);
  res.status(401).json({ error: `アカウント名またはパスワードが正しくありません（残り ${fail.remainingAttempts} 回）` });
});

app.post('/api/auth/register', authLimiter, (req, res) => {
  const { username, accountName, password, passwordConfirm } = req.body || {};
  const inputName = cleanStr(username ?? accountName, 50);
  const inputPw = String(password || '').trim();
  const inputPwConfirm = passwordConfirm !== undefined ? String(passwordConfirm || '').trim() : inputPw;

  if (!inputName) return res.status(400).json({ error: 'アカウント名を入力してください' });
  if (inputName.toLowerCase() === 'admin') return res.status(400).json({ error: '「admin」は予約されているためアカウント名に使用できません' });
  if (!inputPw || inputPw.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `パスワードは${MIN_PASSWORD_LENGTH}文字以上で入力してください` });
  }
  if (inputPwConfirm !== undefined && inputPw !== inputPwConfirm) {
    return res.status(400).json({ error: '確認用パスワードが一致しません' });
  }
  if (isWeakCommonPassword(inputPw)) {
    return res.status(400).json({ error: '推測されやすい一般的なパスワードは使用できません。別のパスワードを設定してください。' });
  }
  if (inputPw.toLowerCase() === inputName.toLowerCase()) {
    return res.status(400).json({ error: 'アカウント名と同じパスワードは設定できません' });
  }

  const existingUsers = getUsersList();
  if (existingUsers.length >= 50) {
    return res.status(400).json({ error: '登録可能なアカウント数の上限（50件）に達しています' });
  }
  if (existingUsers.some((u) => u.name.toLowerCase() === inputName.toLowerCase())) {
    return res.status(409).json({ error: 'そのアカウント名はすでに登録されています' });
  }

  const newId = `u_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const pwHash = hashPassword(inputPw);
  const today = getTodayJST();
  const newUserRecord = {
    id: newId,
    name: inputName,
    role: 'member',
    suspended: false,
    pwChangedAt: today,
    password: pwHash,
    passwordHash: pwHash,
    tokenVersion: 1
  };

  const nextUsers = [
    ...existingUsers.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.role || 'member',
      suspended: Boolean(u.suspended),
      pwChangedAt: u.pwChangedAt || '',
      password: u.passwordHash
    })),
    {
      id: newUserRecord.id,
      name: newUserRecord.name,
      role: newUserRecord.role,
      suspended: false,
      pwChangedAt: today,
      password: pwHash
    }
  ];

  const curS = getAppSettings();
  saveAppSettings({ ...curS, users: nextUsers });
  upsertUserProfiles([newUserRecord]);
  recordPasswordHistory(`user:${newId}`, pwHash);
  writeAuditLog(req, 'USER_REGISTER', `新規アカウント「${inputName}」(${newId}) を作成`);

  const sid = createSessionRecord(req, newId);
  const authToken = getAppAuthToken(newUserRecord, sid);
  const csrfToken = deriveCsrfToken(authToken);
  res.setHeader('Set-Cookie', [
    buildCookie(req, 'rm_auth', authToken, SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_sid', sid, SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_user', encodeURIComponent(newId), SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_csrf', csrfToken, SESSION_MAX_AGE_SEC, false)
  ]);

  return res.status(201).json({
    ok: true,
    userId: newId,
    userName: inputName,
    role: 'member',
    csrfToken
  });
});

app.post('/api/auth/logout', (req, res) => {
  const userId = resolveUserId(req);
  const cookies = parseCookies(req);
  if (cookies.rm_sid) { try { db.prepare('UPDATE active_sessions SET revoked = 1 WHERE id = ?').run(cookies.rm_sid); } catch {} }
  const user = getUsersList().find((u) => u.id === userId);
  writeAuditLog(req, 'LOGOUT', `アカウント「${user ? user.name : userId}」(${userId}) ログアウト実行`);
  res.setHeader('Set-Cookie', [
    buildCookie(req, 'rm_auth', '', 0, true),
    buildCookie(req, 'rm_sid', '', 0, true),
    buildCookie(req, 'rm_admin', '', 0, true),
    buildCookie(req, 'rm_user', '', 0, true),
    buildCookie(req, 'rm_csrf', '', 0, false)
  ]);
  res.json({ ok: true });
});

app.post('/api/admin/login', authLimiter, (req, res) => {
  const s = getAppSettings();
  const { username, accountName, password, totpCode } = req.body || {};
  const inputAdminUser = cleanStr(username ?? accountName, 60);
  const inputPw = String(password || '');

  const lock = checkLoginLock(req, 'admin', inputAdminUser);
  if (lock.locked) return res.status(429).json({ error: `管理ログインがロックされています。あと ${lock.remainSec} 秒お待ちください。` });

  const expectedAdminUser = cleanStr(s.adminUsername || ENV_ADMIN_USERNAME, 60);
  const currentPwHash = String(s.adminPassword || ENV_ADMIN_PASSWORD);
  const users = getUsersList();
  const isAdminUserValid = Boolean(inputAdminUser) && inputAdminUser.toLowerCase() === expectedAdminUser.toLowerCase();

  if (isAdminUserValid && verifyPassword(inputPw, currentPwHash)) {
    if (s.totpEnabled && s.totpSecret) {
      if (!verifyTotpCode(s.totpSecret, totpCode)) {
        const fail = recordLoginFailure(req, 'admin', inputAdminUser);
        writeAuditLog(req, 'ADMIN_TOTP_FAIL', `管理者「${inputAdminUser}」2段階認証コード不一致`);
        return res.status(401).json({ error: `2段階認証コード（6桁）が正しくありません（残り ${fail.remainingAttempts} 回）` });
      }
    }
    clearLoginFailure(req, 'admin', inputAdminUser);
    const cookies = parseCookies(req);
    const sessionUser = users.find((u) => u.id === (cookies.rm_user || '') && !u.suspended);
    const targetUser = sessionUser || users.find((u) => !u.suspended) || users[0];
    const sid = cookies.rm_sid || createSessionRecord(req, targetUser.id);
    const adminTok = getAdminToken();
    const appTok = getAppAuthToken(targetUser, sid);
    const csrfTok = deriveCsrfToken(adminTok);
    writeAuditLog(req, 'ADMIN_LOGIN', `管理者「${inputAdminUser}」ログイン成功（表示ユーザー: ${targetUser.name}）`);

    const respCookies = [
      buildCookie(req, 'rm_admin', adminTok, 86400, true),
      buildCookie(req, 'rm_auth', appTok, SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_sid', sid, SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_user', encodeURIComponent(targetUser.id), SESSION_MAX_AGE_SEC, true),
      buildCookie(req, 'rm_csrf', csrfTok, 86400, false)
    ];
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

app.post('/api/admin/totp/setup', requireAdmin, (req, res) => {
  const enable = Boolean(req.body?.enable);
  const s = getAppSettings();
  if (!enable) {
    saveAppSettings({ ...s, totpEnabled: false, totpSecret: '' });
    writeAuditLog(req, 'TOTP_DISABLED', '管理者2段階認証を無効化');
    return res.json({ ok: true, totpEnabled: false });
  }
  const secret = String(req.body?.secret || '').trim() || generateTotpSecret();
  const code = String(req.body?.code || '').trim();
  if (!code) {
    const label = encodeURIComponent(`ReceiptManager:${s.adminUsername || ENV_ADMIN_USERNAME}`);
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=ReceiptManager`;
    return res.json({ ok: true, pending: true, secret, otpauthUrl });
  }
  if (!verifyTotpCode(secret, code)) {
    return res.status(400).json({ error: '確認コードが一致しません。認証アプリの現在表示中の6桁コードを入力してください。' });
  }
  saveAppSettings({ ...s, totpEnabled: true, totpSecret: secret });
  writeAuditLog(req, 'TOTP_ENABLED', '管理者2段階認証を有効化');
  res.json({ ok: true, totpEnabled: true });
});

app.post('/api/admin/revoke-sessions', requireAdmin, (req, res) => {
  if (!verifyAdminReauth(req)) return res.status(401).json({ error: '再認証用の管理パスワードが正しくありません' });
  const reason = cleanStr(req.body?.reason, 120);
  revokeAllUserSessions();
  writeAuditLog(req, 'REVOKE_ALL_SESSIONS', `全ユーザーの既存セッションを強制無効化${reason ? `（理由: ${reason}）` : ''}`);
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

// --- 監査ログ API（検索・フィルタ・改ざん検証） ---
app.get('/api/admin/audit-logs', requireAdmin, (req, res) => {
  pruneAuditLogs();
  const actionFilter = cleanStr(req.query?.action, 60);
  const ipFilter = cleanStr(req.query?.ip, 60);
  const qFilter = cleanStr(req.query?.q, 100).toLowerCase();
  let rows = db.prepare('SELECT id, timestamp, ip, action, detail, chain_hash FROM audit_logs ORDER BY id DESC LIMIT 200').all();
  if (actionFilter && actionFilter !== 'ALL') rows = rows.filter((r) => r.action === actionFilter);
  if (ipFilter) rows = rows.filter((r) => String(r.ip || '').includes(ipFilter));
  if (qFilter) rows = rows.filter((r) => String(r.detail || '').toLowerCase().includes(qFilter) || String(r.action || '').toLowerCase().includes(qFilter));
  res.json(rows.slice(0, 100));
});

app.get('/api/admin/audit-logs/verify-chain', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, timestamp, ip, action, detail, chain_hash FROM audit_logs ORDER BY id ASC').all();
  let prevHash = 'GENESIS';
  for (const r of rows) {
    if (!r.chain_hash) { prevHash = 'LEGACY'; continue; }
    const expected = computeAuditChainHash(prevHash === 'LEGACY' ? 'GENESIS' : prevHash, r.timestamp, r.ip, r.action, r.detail);
    if (prevHash !== 'LEGACY' && !safeEqualHex(r.chain_hash, expected)) {
      return res.json({ ok: false, tamperedId: r.id, message: `監査ログ ID:${r.id} (${r.timestamp}) でハッシュ不整合（改ざんまたは欠損）を検知しました` });
    }
    prevHash = r.chain_hash;
  }
  res.json({ ok: true, checkedCount: rows.length, message: `全 ${rows.length} 件の監査ログハッシュチェーンは正常です` });
});

app.delete('/api/admin/audit-logs', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM audit_logs').run();
  writeAuditLog(req, 'AUDIT_LOG_CLEAR', '監査ログを初期化しました');
  res.json({ ok: true });
});

// --- 設定・パスワード変更 API ---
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
  if (isWeakCommonPassword(nextPw)) return res.status(400).json({ error: '推測されやすい一般的なパスワードは使用できません。別のパスワードを設定してください。' });

  const users = getUsersList();
  const idx = users.findIndex((u) => u.id === userId);
  if (idx === -1) return res.status(404).json({ error: 'ユーザーが見つかりません' });

  const targetUser = users[idx];
  if (nextPw.toLowerCase() === String(targetUser.name || '').toLowerCase()) {
    return res.status(400).json({ error: 'アカウント名と同じパスワードは設定できません' });
  }
  if (!verifyPassword(curPw, targetUser.passwordHash)) {
    writeAuditLog(req, 'USER_PW_CHANGE_FAIL', `[${userId}] 現在のパスワード不一致`);
    return res.status(401).json({ error: '現在のパスワードが正しくありません' });
  }
  if (isPasswordReused(`user:${userId}`, nextPw, targetUser.passwordHash)) {
    return res.status(400).json({ error: `直近${PASSWORD_HISTORY_LIMIT}回に使用したパスワードは再利用できません` });
  }

  const nextHash = hashPassword(nextPw);
  const nextVer = (targetUser.tokenVersion || 1) + 1;
  const updatedUser = { ...targetUser, password: nextHash, passwordHash: nextHash, tokenVersion: nextVer, pwChangedAt: getTodayJST() };
  users[idx] = updatedUser;

  const s = getAppSettings();
  saveAppSettings({ ...s, users: users.map((u) => ({ id: u.id, name: u.name, role: u.role, suspended: u.suspended, pwChangedAt: u.pwChangedAt, password: u.passwordHash })) });
  upsertUserProfiles(users, new Set([userId]));
  recordPasswordHistory(`user:${userId}`, nextHash);
  writeAuditLog(req, 'USER_PW_CHANGE', `[${userId}] 個人パスワードを変更`);

  const cookies = parseCookies(req);
  const sid = cookies.rm_sid || createSessionRecord(req, updatedUser.id);
  const nextAuthTok = getAppAuthToken(updatedUser, sid);
  res.setHeader('Set-Cookie', [
    buildCookie(req, 'rm_auth', nextAuthTok, SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_sid', sid, SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_user', encodeURIComponent(updatedUser.id), SESSION_MAX_AGE_SEC, true),
    buildCookie(req, 'rm_csrf', deriveCsrfToken(nextAuthTok), SESSION_MAX_AGE_SEC, false)
  ]);
  res.json({ ok: true });
});

function getStorageStats() {
  const usedPaths = getUsedImageNames();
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

  let backupTotalKB = 0, backupFileCount = 0;
  if (fs.existsSync(BACKUP_DIR)) {
    for (const bf of fs.readdirSync(BACKUP_DIR)) {
      if (bf.endsWith('.db') || bf.endsWith('.enc') || bf.endsWith('.rmbak')) {
        try { backupTotalKB += Math.round(fs.statSync(path.join(BACKUP_DIR, bf)).size / 1024); backupFileCount++; } catch {}
      }
    }
  }

  let freeDiskMB = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const stfs = fs.statfsSync(DATA_DIR);
      freeDiskMB = Math.round((Number(stfs.bavail) * Number(stfs.bsize)) / (1024 * 1024));
    }
  } catch {}
  const rssMB = Math.round((process.memoryUsage()?.rss || 0) / (1024 * 1024));

  return {
    dbSizeKB, receiptCount, incomeCount, itemCount, barcodeCount,
    uploadCount: uploadFiles.length,
    uploadSizeMB: (totalUploadBytes / (1024 * 1024)).toFixed(2),
    unusedCount,
    unusedSizeMB: (unusedBytes / (1024 * 1024)).toFixed(2),
    backupTotalKB, backupFileCount, backupMaxFiles: BACKUP_MAX_FILES,
    backupEncrypted: Boolean(BACKUP_ENCRYPT_KEY),
    backupMirrorConfigured: Boolean(BACKUP_MIRROR_DIR),
    fileEncrypted: Boolean(FILE_ENC_SECRET),
    fieldEncrypted: Boolean(FIELD_ENC_SECRET),
    securityProfile: SECURITY_PROFILE,
    freeDiskMB, rssMB,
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

  const safeUsers = getUsersList().map(({ id, name, role, suspended, pwChangedAt }) => ({ id, name, role: role || 'member', suspended: Boolean(suspended), pwChangedAt: pwChangedAt || '', password: '' }));
  res.json({
    ...getPublicSettings(req),
    users: safeUsers,
    requireAppAuth: Boolean(s.requireAppAuth),
    totpEnabled: Boolean(s.totpEnabled),
    adminUsername: cleanStr(s.adminUsername || ENV_ADMIN_USERNAME, 50),
    backups,
    locks: getActiveLocks(),
    ocrStatus: getOcrEngineStatus(),
    stats: getStorageStats(),
    lanAddresses: getLanAddresses().map((ip) => `http://${ip}:${PORT}`)
  });
});

app.post('/api/admin/vacuum', requireAdmin, (req, res) => {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    writeAuditLog(req, 'DB_VACUUM', 'SQLiteデータベースの最適化（VACUUM）を実行');
    res.json({ ok: true, stats: getStorageStats() });
  } catch (err) {
    res.status(500).json({ error: err.message || 'DB最適化に失敗しました' });
  }
});

app.post('/api/admin/ocr/preload', requireAdmin, heavyAiLimiter, async (req, res) => {
  try {
    const engine = req.body?.engine === 'tesseract' ? 'tesseract' : 'transformers';
    const reqModelId = cleanStr(req.body?.modelId || '', 120);
    if (reqModelId && engine === 'transformers') {
      configureModelRuntime({ modelId: reqModelId });
      const curS = getAppSettings();
      saveAppSettings({ ...curS, ocrModelId: reqModelId });
    }
    const status = await withTimeout(preloadOcrEngine(engine, reqModelId), Math.max(OCR_TIMEOUT_MS, 600000), 'AIモデルダウンロード・ロード');
    writeAuditLog(req, 'OCR_PRELOAD', `エンジン=${engine} モデル=${reqModelId || status.modelId}`);
    res.json({ ok: true, status });
  } catch (err) {
    res.status(500).json({ error: err.message || 'AIモデルダウンロード・ロードに失敗しました' });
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
      const role = u.role === 'readonly' ? 'readonly' : 'member';
      const suspended = id === 'default' ? false : Boolean(u.suspended);
      const prevUser = existingMap.get(id);
      const rawPw = String(u.password ?? '').trim();

      if (!prevUser && rawPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `新規ユーザー「${name}」のパスワードは${MIN_PASSWORD_LENGTH}文字以上で必須入力です` });
      if (rawPw.length > 0 && rawPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `ユーザー「${name}」のパスワードは${MIN_PASSWORD_LENGTH}文字以上にしてください` });
      if (rawPw.length > 0 && isWeakCommonPassword(rawPw)) return res.status(400).json({ error: `ユーザー「${name}」に脆弱なパスワードは設定できません` });
      if (rawPw.length > 0 && rawPw.toLowerCase() === name.toLowerCase()) return res.status(400).json({ error: `ユーザー「${name}」のパスワードはアカウント名と同一にできません` });
      if (rawPw.length > 0 && isPasswordReused(`user:${id}`, rawPw, prevUser?.passwordHash)) return res.status(400).json({ error: `ユーザー「${name}」は直近${PASSWORD_HISTORY_LIMIT}回に使用したパスワードを再利用できません` });

      let passwordHash;
      if (rawPw.length > 0) {
        passwordHash = hashPassword(rawPw);
        if (prevUser) bumpedUserIds.add(id);
      } else {
        passwordHash = prevUser ? prevUser.passwordHash : hashPassword(ENV_APP_PASSWORD);
      }

      const pwChangedAt = rawPw.length > 0 ? getTodayJST() : (prevUser?.pwChangedAt || getTodayJST());
      sanitized.push({ id, name, role, suspended, pwChangedAt, password: passwordHash, passwordHash, tokenVersion: prevUser ? prevUser.tokenVersion : 1, newPlainPw: rawPw.length > 0 ? rawPw : '' });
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
        db.prepare('DELETE FROM active_sessions WHERE user_id = ?').run(oldU.id);
        db.prepare('DELETE FROM password_history WHERE scope_key = ?').run(`user:${oldU.id}`);
        writeAuditLog(req, 'USER_DELETED', `ユーザー「${oldU.name}」(${oldU.id}) を削除`);
      }
    }

    for (const su of sanitized) {
      if (su.suspended) db.prepare('UPDATE active_sessions SET revoked = 1 WHERE user_id = ?').run(su.id);
    }

    updates.users = sanitized.map(({ id, name, role, suspended, pwChangedAt, password }) => ({ id, name, role, suspended, pwChangedAt, password }));
    upsertUserProfiles(sanitized, bumpedUserIds);
    for (const u of sanitized) { if (u.newPlainPw) recordPasswordHistory(`user:${u.id}`, u.passwordHash); }
  }

  if (typeof body.adminUsername === 'string' && body.adminUsername.trim().length > 0) updates.adminUsername = cleanStr(body.adminUsername, 50);
  Object.assign(updates, sanitizeUserPrefsPayload(body, null));

  if (body.ocrEngine === 'transformers' || body.ocrEngine === 'tesseract') updates.ocrEngine = body.ocrEngine;
  if (typeof body.ocrModelId === 'string' && body.ocrModelId.trim()) {
    const cleanMid = cleanStr(body.ocrModelId, 120);
    if (FREE_MODEL_CATALOG.some((m) => m.id === cleanMid) || cleanMid.startsWith('onnx-community/') || cleanMid.startsWith('Xenova/')) {
      updates.ocrModelId = cleanMid;
      configureModelRuntime({ modelId: cleanMid });
    }
  }
  if (body.ocrMaxSide !== undefined) updates.ocrMaxSide = clampInt(body.ocrMaxSide, 480, 2400, 1260);
  if (typeof body.ocrAutoRun === 'boolean') updates.ocrAutoRun = body.ocrAutoRun;

  const currentSettings = getAppSettings();
  if (typeof body.newAdminPassword === 'string' && body.newAdminPassword.trim().length > 0) {
    const nextAdminPw = body.newAdminPassword.trim();
    if (nextAdminPw.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `管理パスワードは${MIN_PASSWORD_LENGTH}文字以上にしてください` });
    if (isWeakCommonPassword(nextAdminPw)) return res.status(400).json({ error: '推測されやすい一般的な管理パスワードは使用できません' });
    if (isPasswordReused('admin', nextAdminPw, currentSettings.adminPassword)) return res.status(400).json({ error: `管理パスワードは直近${PASSWORD_HISTORY_LIMIT}回に使用したものを再利用できません` });
    const nextAdminHash = hashPassword(nextAdminPw);
    updates.adminPassword = nextAdminHash;
    updates.adminPwChangedAt = getTodayJST();
    recordPasswordHistory('admin', nextAdminHash);
  }

  saveAppSettings({ ...currentSettings, ...updates });

  // マスタ一覧や既定値が変更された場合、全ユーザーの個別設定にも同期して反映する
  const masterSyncKeys = ['payers', 'defaultPayer', 'storages', 'categories', 'incomeCategories', 'paymentMethods', 'defaultPayment', 'defaultTaxType', 'autoUpdateBarcodeOnSave'];
  const masterPartial = {};
  for (const mk of masterSyncKeys) {
    if (mk in updates) masterPartial[mk] = updates[mk];
  }
  if (Object.keys(masterPartial).length > 0) {
    const allU = getUsersList();
    for (const u of allU) {
      saveUserSettings(u.id, masterPartial);
    }
  }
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
  const usedPaths = getUsedImageNames();
  const uploadFiles = fs.readdirSync(UPLOAD_DIR);
  const delOwner = db.prepare('DELETE FROM upload_owners WHERE filename = ?');
  let deleted = 0;
  for (const f of uploadFiles) {
    if (!usedPaths.has(f)) { fs.unlinkSync(path.join(UPLOAD_DIR, f)); delOwner.run(f); deleted++; }
  }
  writeAuditLog(req, 'IMAGE_CLEANUP', `未使用画像 ${deleted}件を削除`);
  res.json({ ok: true, deleted });
});

// --- ウォレット（口座・電子マネー・現金残高）API ---
app.get('/api/wallets', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM wallets WHERE user_id = ? ORDER BY created_at ASC').all(userId));
});

app.post('/api/wallets', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const name = cleanStr(req.body?.name, 50);
  const kind = cleanStr(req.body?.kind || '現金', 30);
  const balance = clampInt(req.body?.balance ?? 0, -1000000000, 1000000000, 0);
  if (!name) return res.status(400).json({ error: '口座・ウォレット名を入力してください' });
  const id = `w_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO wallets (id, user_id, name, kind, balance, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').run(id, userId, name, kind, balance);
  broadcastUpdate('all', userId);
  res.status(201).json({ ok: true, id });
});

app.patch('/api/wallets/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const id = cleanStr(req.params.id, 60);
  const row = db.prepare('SELECT balance FROM wallets WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) return res.status(404).json({ error: 'ウォレットが見つかりません' });
  let nextBal = Number(row.balance) || 0;
  if (typeof req.body?.delta === 'number' && Number.isFinite(req.body.delta)) {
    nextBal = clampInt(nextBal + Math.round(req.body.delta), -1000000000, 1000000000, nextBal);
  } else if (req.body?.balance !== undefined) {
    nextBal = clampInt(req.body.balance, -1000000000, 1000000000, nextBal);
  }
  db.prepare('UPDATE wallets SET balance = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ?').run(nextBal, id, userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true, balance: nextBal });
});

app.delete('/api/wallets/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM wallets WHERE id = ? AND user_id = ?').run(cleanStr(req.params.id, 60), userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

// --- サブスクリプション契約管理 API ---
app.get('/api/subscriptions', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM subscriptions WHERE user_id = ? ORDER BY next_billing_date ASC, created_at DESC').all(userId));
});

app.post('/api/subscriptions', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const name = cleanStr(req.body?.name, 80);
  const amount = clampInt(req.body?.amount, 1, 100000000, 0);
  const cycle = req.body?.cycle === 'yearly' ? 'yearly' : 'monthly';
  const nextBillingDate = isValidDateStr(req.body?.nextBillingDate) ? req.body.nextBillingDate : getTodayJST();
  const paymentMethod = cleanStr(req.body?.paymentMethod || 'クレジットカード', 30);
  const memo = cleanStr(req.body?.memo || '', 150);
  if (!name || amount <= 0) return res.status(400).json({ error: 'サービス名と金額（1円以上）を入力してください' });
  const id = `sub_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO subscriptions (id, user_id, name, amount, cycle, next_billing_date, payment_method, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, userId, name, amount, cycle, nextBillingDate, paymentMethod, encryptFieldText(memo));
  broadcastUpdate('all', userId);
  res.status(201).json({ ok: true, id });
});

app.delete('/api/subscriptions/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM subscriptions WHERE id = ? AND user_id = ?').run(cleanStr(req.params.id, 60), userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

// --- カレンダー自由メモ API ---
app.get('/api/calendar-notes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM calendar_notes WHERE user_id = ? ORDER BY date ASC, created_at ASC').all(userId));
});

app.post('/api/calendar-notes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const date = isValidDateStr(req.body?.date) ? req.body.date : getTodayJST();
  const title = cleanStr(req.body?.title, 100);
  const kind = cleanStr(req.body?.kind || '予定', 20);
  if (!title) return res.status(400).json({ error: '予定・メモ内容を入力してください' });
  const id = `cn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO calendar_notes (id, user_id, date, title, kind) VALUES (?, ?, ?, ?, ?)').run(id, userId, date, title, kind);
  broadcastUpdate('all', userId);
  res.status(201).json({ ok: true, id });
});

app.delete('/api/calendar-notes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM calendar_notes WHERE id = ? AND user_id = ?').run(cleanStr(req.params.id, 60), userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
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
  const fromPayer = cleanStr(req.body?.fromPayer, 30);
  const toPayer = cleanStr(req.body?.toPayer, 30);
  const amount = clampInt(req.body?.amount, 0, 1000000000, 0);
  const defaultMemo = (fromPayer && toPayer && amount > 0) ? `${fromPayer} → ${toPayer} (${amount.toLocaleString()}円) 精算済` : '精算完了';
  const memo = cleanStr(req.body?.memo || defaultMemo, 150);
  const id = `settle_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO split_settlements (id, user_id, settled_date, from_payer, to_payer, amount, memo) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, userId, settledDate, fromPayer, toPayer, amount, memo);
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
  const rows = db.prepare('SELECT * FROM savings_goals WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  res.json(rows.map((g) => ({ ...g, memo: decryptFieldText(g.memo || '') })));
});

app.post('/api/goals', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, targetAmount, savedAmount = 0, deadline = '', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 60), tAmt = clampInt(targetAmount, 0, 1000000000, 0);
  if (!cleanTitle || tAmt <= 0) return res.status(400).json({ error: '目標名と目標金額（1円以上）を入力してください' });
  const cleanDeadline = deadline && isValidDateStr(deadline) ? deadline : '';
  const id = `goal_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO savings_goals (id, user_id, title, target_amount, saved_amount, deadline, memo) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, userId, cleanTitle, tAmt, clampInt(savedAmount, 0, 1000000000, 0), cleanDeadline, encryptFieldText(cleanStr(memo, 200)));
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
  const rows = db.prepare('SELECT * FROM incomes WHERE user_id = ? ORDER BY date DESC, created_at DESC').all(userId);
  res.json(rows.map((i) => ({ ...i, memo: decryptFieldText(i.memo || '') })));
});

app.post('/api/incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { date, title, category = '給与・バイト', amount, receiver = '自分', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 1000000000, 0);
  if (!isValidDateStr(date) || !cleanTitle || numAmount <= 0) return res.status(400).json({ error: '日付・項目名・金額（1円以上）を正しく入力してください' });
  const id = `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  db.prepare('INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, userId, date, cleanTitle, cleanStr(category, 30) || '給与・バイト', numAmount, cleanStr(receiver, 30) || '自分', encryptFieldText(cleanStr(memo, 200)));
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
    .run(date, cleanTitle, cleanStr(category, 30) || '給与・バイト', numAmount, cleanStr(receiver, 30) || '自分', encryptFieldText(cleanStr(memo, 200)), id, userId);
  if (info.changes === 0) return res.status(404).json({ error: '対象の収入記録が見つかりません' });
  broadcastUpdate('incomes', userId);
  res.json({ ok: true });
});

app.delete('/api/incomes/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const existing = db.prepare('SELECT id, date, title, amount, category, receiver, memo FROM incomes WHERE id = ? AND user_id = ?').get(req.params.id, userId);
  if (existing) {
    moveToTrash(userId, 'income', { ...existing, memo: decryptFieldText(existing.memo || '') });
    db.prepare('DELETE FROM incomes WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    writeAuditLog(req, 'INCOME_DELETE', `[${userId}] ${existing.date} ${existing.title} ¥${existing.amount}（ゴミ箱へ移動）`);
  }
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
// 固定費（recurring_expenses）と定期収入（recurring_incomes）で共通の一覧・有効切替・当月スキップ・削除ルート
function registerRecurringCommonRoutes({ base, table, broadcastType, skipAuditAction, skipAuditLabel }) {
  app.get(base, requireAuth, (req, res) => {
    const userId = resolveUserId(req);
    res.json(db.prepare(`SELECT * FROM ${table} WHERE user_id = ? ORDER BY day_of_month ASC`).all(userId).map((r) => ({ ...r, active: Boolean(r.active) })));
  });

  app.patch(`${base}/:id`, requireAuth, (req, res) => {
    const userId = resolveUserId(req);
    if (typeof req.body?.active === 'boolean') {
      db.prepare(`UPDATE ${table} SET active = ? WHERE id = ? AND user_id = ?`).run(req.body.active ? 1 : 0, req.params.id, userId);
      broadcastUpdate(broadcastType, userId);
    }
    res.json({ ok: true });
  });

  app.post(`${base}/:id/skip-month`, requireAuth, (req, res) => {
    const userId = resolveUserId(req);
    const ym = getTodayJST().slice(0, 7);
    db.prepare(`UPDATE ${table} SET last_posted_ym = ? WHERE id = ? AND user_id = ?`).run(ym, req.params.id, userId);
    writeAuditLog(req, skipAuditAction, `[${userId}] ${ym} ${skipAuditLabel}スキップ`);
    broadcastUpdate(broadcastType, userId);
    res.json({ ok: true, skippedYm: ym });
  });

  app.delete(`${base}/:id`, requireAuth, (req, res) => {
    const userId = resolveUserId(req);
    db.prepare(`DELETE FROM ${table} WHERE id = ? AND user_id = ?`).run(req.params.id, userId);
    broadcastUpdate(broadcastType, userId);
    res.json({ ok: true });
  });
}

// 当月分の未計上ルールを走査して計上処理（postRule）を呼ぶ共通ループ
function processDueRecurringRules(table, postRule, forceNow = false, targetUserId = null) {
  const today = getTodayJST(), ym = today.slice(0, 7), [yNum, mNum] = ym.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate(), currentDay = Number(today.slice(8, 10));
  const rules = targetUserId ? db.prepare(`SELECT * FROM ${table} WHERE active = 1 AND user_id = ?`).all(targetUserId) : db.prepare(`SELECT * FROM ${table} WHERE active = 1`).all();
  const markPosted = db.prepare(`UPDATE ${table} SET last_posted_ym = ? WHERE id = ?`);
  let postedCount = 0;
  for (const r of rules) {
    if (r.last_posted_ym === ym) continue;
    const targetDay = Math.min(lastDayOfMonth, Math.max(1, Number(r.day_of_month) || 1));
    if (!forceNow && currentDay < targetDay) continue;
    postRule(r, `${ym}-${String(targetDay).padStart(2, '0')}`);
    markPosted.run(ym, r.id);
    postedCount++;
  }
  if (postedCount > 0) broadcastUpdate('all', targetUserId);
  return postedCount;
}

registerRecurringCommonRoutes({ base: '/api/recurring', table: 'recurring_expenses', broadcastType: 'recurring', skipAuditAction: 'RECURRING_SKIP_MONTH', skipAuditLabel: '固定費' });
registerRecurringCommonRoutes({ base: '/api/recurring-incomes', table: 'recurring_incomes', broadcastType: 'recurring_incomes', skipAuditAction: 'RECURRING_INC_SKIP_MONTH', skipAuditLabel: '定期収入' });

app.post('/api/recurring', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, store, amount, dayOfMonth = 1, payer = '自分', paymentMethod = 'クレジットカード', category = '固定費・サブスク' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 100000000, 0);
  if (!cleanTitle || numAmount <= 0) return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  const id = `rec_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, dom = clampInt(dayOfMonth, 1, 31, 1);
  db.prepare('INSERT INTO recurring_expenses (id, user_id, title, store, amount, day_of_month, payer, payment_method, category, active, last_posted_ym) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, "")')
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

function processRecurringExpenses(forceNow = false, targetUserId = null) {
  return processDueRecurringRules('recurring_expenses', (r, date) => {
    insertReceiptTx({
      id: `r_auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      userId: r.user_id || 'default', date,
      store: r.store || r.title, payer: r.payer || '自分', paymentMethod: r.payment_method || 'クレジットカード',
      overallDiscount: 0, overallDiscountReason: '', rewardPoints: 0, taxType: '内税', manualTotal: r.amount,
      memo: '【固定費自動計上】', imagePath: '', isDraft: false,
      items: [{ name: r.title, unitPrice: r.amount, qty: 1, remainingQty: 0, taxMode: 'inc', discountVal: 0, discountType: 'yen', category: r.category || '固定費・サブスク', storage: '常温', expiryDate: '', status: 'consumed' }]
    });
  }, forceNow, targetUserId);
}

app.post('/api/recurring/run', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const count = processRecurringExpenses(true, userId), incCount = processRecurringIncomes(true, userId);
  writeAuditLog(req, 'RECURRING_RUN', `[${userId}] 手動反映 固定費=${count}件 / 定期収入=${incCount}件`);
  res.json({ ok: true, count: count + incCount, expenseCount: count, incomeCount: incCount });
});

app.post('/api/recurring-incomes', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { title, category = '給与・バイト', amount, dayOfMonth = 25, receiver = '自分', memo = '' } = req.body || {};
  const cleanTitle = cleanStr(title, 80), numAmount = clampInt(amount, 0, 1000000000, 0);
  if (!cleanTitle || numAmount <= 0) return res.status(400).json({ error: '項目名と金額（1円以上）は必須です' });
  const id = `rinc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, dom = clampInt(dayOfMonth, 1, 31, 25);
  db.prepare('INSERT INTO recurring_incomes (id, user_id, title, category, amount, day_of_month, receiver, memo, active, last_posted_ym) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, "")')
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

function processRecurringIncomes(forceNow = false, targetUserId = null) {
  return processDueRecurringRules('recurring_incomes', (r, date) => {
    db.prepare('INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`inc_auto_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, r.user_id || 'default', date, r.title, r.category || '給与・バイト', Number(r.amount) || 0, r.receiver || '自分', encryptFieldText(r.memo || '【定期収入自動計上】'));
  }, forceNow, targetUserId);
}

// --- SSE ---
app.get('/api/events', requireAuth, (req, res) => {
  const ip = getClientIp(req);
  let ipCount = 0;
  for (const c of sseClients) { if (c.ip === ip) ipCount++; }
  if (sseClients.size >= MAX_SSE_CLIENTS || ipCount >= MAX_SSE_PER_IP) {
    return res.status(429).json({ error: 'リアルタイム同期の同時接続数が上限に達しました' });
  }
  const streamUserId = resolveUserId(req);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(`data: ${JSON.stringify({ type: 'connected', userId: streamUserId })}\n\n`);
  const client = { res, userId: streamUserId, ip };
  sseClients.add(client);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(keepAlive); sseClients.delete(client); });
});

// --- DB ヘルパー ---
function getAllReceipts(userId = 'default') {
  const receiptRows = db.prepare('SELECT * FROM receipts WHERE user_id = ? ORDER BY date DESC, created_at DESC').all(userId);
  if (receiptRows.length === 0) return [];
  const itemRows = db.prepare('SELECT i.* FROM items i INNER JOIN receipts r ON i.receipt_id = r.id WHERE r.user_id = ?').all(userId);
  const byReceipt = new Map();
  for (const row of itemRows) {
    if (!byReceipt.has(row.receipt_id)) byReceipt.set(row.receipt_id, []);
    byReceipt.get(row.receipt_id).push({
      id: row.id, janCode: row.jan_code || '', name: row.name, unitPrice: row.unit_price, qty: row.qty,
      remainingQty: row.remaining_qty !== null && row.remaining_qty !== undefined ? row.remaining_qty : row.qty,
      taxMode: row.tax_mode, discountVal: row.discount_val, discountType: row.discount_type,
      category: row.category, storage: row.storage, expiryDate: row.expiry_date, status: row.status,
      splitMode: row.split_mode || 'equal', splitPayer: row.split_payer || '',
      splitAmount: row.split_amount === null || row.split_amount === undefined ? '' : row.split_amount
    });
  }
  return receiptRows.map((r) => ({
    id: r.id, userId: r.user_id || 'default', date: r.date, store: r.store,
    payer: r.payer || '自分', paymentMethod: r.payment_method || '現金',
    overallDiscount: Number(r.overall_discount) || 0, overallDiscountReason: r.overall_discount_reason || '',
    rewardPoints: Number(r.reward_points) || 0,
    taxType: r.tax_type || '内税', tax8Base: r.tax8_base ?? '', tax8Amount: r.tax8_amount ?? '',
    tax10Base: r.tax10_base ?? '', tax10Amount: r.tax10_amount ?? '',
    manualTotal: r.manual_total === null ? '' : r.manual_total,
    warrantyUntil: r.warranty_until || '', serialNumber: decryptFieldText(r.serial_number || ''),
    memo: decryptFieldText(r.memo || ''), imagePath: r.image_path || '', isDraft: Boolean(r.is_draft),
    items: byReceipt.get(r.id) || []
  }));
}

function learnBarcodeFromItem(buyDate, it, userId = 'default') {
  const jan = cleanStr(it.janCode, 32), cleanName = cleanStr(it.name, 80);
  if (!jan || !cleanName) return;
  const autoUpdate = getUserSettings(userId).autoUpdateBarcodeOnSave !== false;
  let shelfDays = null;
  if (isValidDateStr(buyDate) && isValidDateStr(it.expiryDate)) {
    const diff = Math.round((new Date(it.expiryDate + 'T00:00:00') - new Date(buyDate + 'T00:00:00')) / 86400000);
    if (diff >= 0 && diff <= 1000) shelfDays = diff;
  }
  if (autoUpdate) {
    db.prepare(`
      INSERT INTO barcode_master (jan_code, name, unit_price, tax_mode, category, storage, shelf_days, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(jan_code) DO UPDATE SET name = excluded.name, unit_price = CASE WHEN excluded.unit_price > 0 THEN excluded.unit_price ELSE barcode_master.unit_price END,
      tax_mode = excluded.tax_mode, category = excluded.category, storage = excluded.storage, shelf_days = COALESCE(excluded.shelf_days, barcode_master.shelf_days), updated_at = CURRENT_TIMESTAMP
    `).run(jan, cleanName, clampInt(it.unitPrice, 0, 10000000, 0), it.taxMode || 'inc', cleanStr(it.category, 30) || 'その他', cleanStr(it.storage, 20) || '冷蔵', shelfDays);
  } else {
    db.prepare('INSERT OR IGNORE INTO barcode_master (jan_code, name, unit_price, tax_mode, category, storage, shelf_days, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)')
      .run(jan, cleanName, clampInt(it.unitPrice, 0, 10000000, 0), it.taxMode || 'inc', cleanStr(it.category, 30) || 'その他', cleanStr(it.storage, 20) || '冷蔵', shelfDays);
  }
}

function replenishStockByName(itemName, userId = 'default') {
  const clean = cleanStr(itemName, 80);
  if (clean) db.prepare("UPDATE stock_items SET level = 'full', updated_at = CURRENT_TIMESTAMP WHERE name = ? AND user_id = ? AND level != 'full'").run(clean, userId);
}

function saveReceiptItems(receiptId, buyDate, items, userId) {
  const uPrefs = getUserSettings(userId);
  const validCats = new Set(uPrefs.categories || DEFAULT_USER_PREFS.categories);
  const validStors = new Set(uPrefs.storages || DEFAULT_USER_PREFS.storages);
  const stmtItem = db.prepare(`
    INSERT INTO items (id, receipt_id, jan_code, name, unit_price, qty, remaining_qty, tax_mode, discount_val, discount_type, category, storage, expiry_date, status, split_mode, split_payer, split_amount)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const it of (items || []).slice(0, 300)) {
    const cleanName = cleanStr(it.name, 100);
    if (!cleanName) continue;
    const itemId = cleanStr(it.id, 40) || `i_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const qtyNum = clampInt(it.qty, 1, 99999, 1);
    const st = ['active', 'consumed', 'wasted'].includes(it.status) ? it.status : 'active';
    const remNum = (st === 'consumed' || st === 'wasted') ? 0 : (it.remainingQty !== undefined && it.remainingQty !== null ? clampInt(it.remainingQty, 0, 99999, qtyNum) : qtyNum);
    const expiryClean = it.expiryDate && isValidDateStr(it.expiryDate) ? it.expiryDate : '';
    const rawCat = cleanStr(it.category, 30);
    const safeCat = validCats.has(rawCat) ? rawCat : (validCats.has('その他') ? 'その他' : [...validCats][0] || 'その他');
    const rawStor = cleanStr(it.storage, 20);
    const safeStor = validStors.has(rawStor) ? rawStor : ([...validStors][0] || '冷蔵');

    stmtItem.run(
      itemId, receiptId, cleanStr(it.janCode, 32), cleanName, clampInt(it.unitPrice, -10000000, 10000000, 0),
      qtyNum, remNum, ['inc', 'ex8', 'ex10'].includes(it.taxMode) ? it.taxMode : 'inc',
      clampInt(it.discountVal, 0, 10000000, 0), it.discountType === 'percent' ? 'percent' : 'yen',
      safeCat, safeStor, expiryClean, st, ['equal', 'sole', 'fixed'].includes(it.splitMode) ? it.splitMode : 'equal',
      cleanStr(it.splitPayer, 30), toNullableInt(it.splitAmount, 0, 100000000)
    );
    learnBarcodeFromItem(buyDate, { ...it, name: cleanName, category: safeCat, storage: safeStor, expiryDate: expiryClean }, userId);
    replenishStockByName(cleanName, userId);
  }
}

function sanitizeImagePathForUser(imagePath, userId) {
  const clean = cleanStr(imagePath, 200);
  if (!clean || !clean.startsWith('/uploads/')) return '';
  const safeName = path.basename(clean);
  if (safeName !== clean.slice('/uploads/'.length)) return '';
  const fullPath = path.join(UPLOAD_DIR, safeName);
  if (!fs.existsSync(fullPath)) return '';
  const owned = db.prepare('SELECT 1 FROM upload_owners WHERE filename = ? AND user_id = ? LIMIT 1').get(safeName, userId);
  const existing = db.prepare('SELECT 1 FROM receipts WHERE image_path = ? AND user_id = ? LIMIT 1').get(`/uploads/${safeName}`, userId);
  if (!owned && !existing) return '';
  return `/uploads/${safeName}`;
}

const insertReceiptTx = db.transaction((receipt) => {
  const userId = receipt.userId || 'default', uPrefs = getUserSettings(userId);
  const validPays = new Set(uPrefs.paymentMethods || DEFAULT_USER_PREFS.paymentMethods);
  const rawPay = cleanStr(receipt.paymentMethod, 30);
  const safePay = validPays.has(rawPay) ? rawPay : (uPrefs.defaultPayment || [...validPays][0] || '現金');
  const dateClean = isValidDateStr(receipt.date) ? receipt.date : getTodayJST();
  const imgClean = sanitizeImagePathForUser(receipt.imagePath, userId);
  const warrantyClean = receipt.warrantyUntil && isValidDateStr(receipt.warrantyUntil) ? receipt.warrantyUntil : '';

  db.prepare(`
    INSERT INTO receipts (id, user_id, date, store, payer, payment_method, overall_discount, overall_discount_reason, reward_points, tax_type, tax8_base, tax8_amount, tax10_base, tax10_amount, manual_total, warranty_until, serial_number, memo, image_path, is_draft)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    receipt.id, userId, dateClean, cleanStr(receipt.store, 80), cleanStr(receipt.payer, 30) || '自分', safePay,
    clampInt(receipt.overallDiscount, 0, 100000000, 0), cleanStr(receipt.overallDiscountReason, 100),
    clampInt(receipt.rewardPoints, 0, 10000000, 0),
    receipt.taxType === '外税' ? '外税' : '内税', toNullableInt(receipt.tax8Base), toNullableInt(receipt.tax8Amount),
    toNullableInt(receipt.tax10Base), toNullableInt(receipt.tax10Amount), toNullableInt(receipt.manualTotal),
    warrantyClean, encryptFieldText(cleanStr(receipt.serialNumber, 100)), encryptFieldText(cleanStr(receipt.memo, 300)), imgClean, receipt.isDraft ? 1 : 0
  );
  saveReceiptItems(receipt.id, dateClean, receipt.items, userId);
});

const updateReceiptTx = db.transaction((id, receipt, userId = 'default') => {
  const uPrefs = getUserSettings(userId);
  const validPays = new Set(uPrefs.paymentMethods || DEFAULT_USER_PREFS.paymentMethods);
  const rawPay = cleanStr(receipt.paymentMethod, 30);
  const safePay = validPays.has(rawPay) ? rawPay : (uPrefs.defaultPayment || [...validPays][0] || '現金');
  const dateClean = isValidDateStr(receipt.date) ? receipt.date : getTodayJST();
  const imgClean = sanitizeImagePathForUser(receipt.imagePath, userId);
  const warrantyClean = receipt.warrantyUntil && isValidDateStr(receipt.warrantyUntil) ? receipt.warrantyUntil : '';

  db.prepare(`
    UPDATE receipts SET date = ?, store = ?, payer = ?, payment_method = ?, overall_discount = ?, overall_discount_reason = ?, reward_points = ?,
      tax_type = ?, tax8_base = ?, tax8_amount = ?, tax10_base = ?, tax10_amount = ?, manual_total = ?, warranty_until = ?, serial_number = ?, memo = ?, image_path = ?, is_draft = ?
    WHERE id = ? AND user_id = ?
  `).run(
    dateClean, cleanStr(receipt.store, 80), cleanStr(receipt.payer, 30) || '自分', safePay,
    clampInt(receipt.overallDiscount, 0, 100000000, 0), cleanStr(receipt.overallDiscountReason, 100),
    clampInt(receipt.rewardPoints, 0, 10000000, 0),
    receipt.taxType === '外税' ? '外税' : '内税', toNullableInt(receipt.tax8Base), toNullableInt(receipt.tax8Amount),
    toNullableInt(receipt.tax10Base), toNullableInt(receipt.tax10Amount), toNullableInt(receipt.manualTotal),
    warrantyClean, encryptFieldText(cleanStr(receipt.serialNumber, 100)), encryptFieldText(cleanStr(receipt.memo, 300)), imgClean, receipt.isDraft ? 1 : 0, id, userId
  );
  db.prepare('DELETE FROM items WHERE receipt_id = ?').run(id);
  saveReceiptItems(id, dateClean, receipt.items, userId);
});

function deleteImageFileIfUnused(imagePath) {
  if (!imagePath || !imagePath.startsWith('/uploads/')) return;
  const safeName = path.basename(imagePath);
  if (db.prepare('SELECT COUNT(*) AS c FROM receipts WHERE image_path = ?').get(`/uploads/${safeName}`).c > 0) return;
  const full = path.join(UPLOAD_DIR, safeName);
  if (fs.existsSync(full)) fs.unlink(full, () => {});
  db.prepare('DELETE FROM upload_owners WHERE filename = ?').run(safeName);
}

// --- 画像アップロード & OCR & AI分析 API ---
app.post('/api/upload', requireAuth, (req, res, next) => {
  upload.single('image')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || 'アップロードに失敗しました' });
    next();
  });
}, (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ファイルがありません' });
  const fullPath = path.join(UPLOAD_DIR, req.file.filename);
  if (!verifyImageMagicBytes(fullPath)) { fs.unlink(fullPath, () => {}); return res.status(400).json({ error: '有効な画像ファイルではありません' }); }
  if (FILE_ENC_SECRET) {
    try {
      const plainBytes = fs.readFileSync(fullPath);
      writeStoredUploadFile(fullPath, plainBytes);
    } catch {
      fs.unlink(fullPath, () => {});
      return res.status(500).json({ error: '画像暗号化に失敗しました' });
    }
  } else {
    hardenFilePermissions(fullPath);
  }
  const userId = resolveUserId(req);
  db.prepare('INSERT INTO upload_owners (filename, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT(filename) DO UPDATE SET user_id = excluded.user_id, created_at = excluded.created_at')
    .run(req.file.filename, userId, Date.now());
  res.json({ imagePath: `/uploads/${req.file.filename}` });
});

app.post('/api/ocr', requireAuth, heavyAiLimiter, async (req, res) => {
  let tempOcrFile = '';
  try {
    const userId = resolveUserId(req), { imagePath, engine = 'auto', modelId: reqModelId = '' } = req.body || {};
    if (!imagePath || typeof imagePath !== 'string' || !imagePath.startsWith('/uploads/')) return res.status(400).json({ error: '有効な画像パスを指定してください' });
    const safeName = path.basename(imagePath);
    if (safeName !== imagePath.slice('/uploads/'.length)) return res.status(400).json({ error: '不正な画像パスです' });
    const fullPath = path.join(UPLOAD_DIR, safeName);
    if (!fs.existsSync(fullPath)) return res.status(404).json({ error: '対象の画像ファイルが見つかりません' });
    if (!isAdminAuthenticated(req)) {
      const owned = db.prepare('SELECT 1 FROM upload_owners WHERE filename = ? AND user_id = ? LIMIT 1').get(safeName, userId)
        || db.prepare('SELECT 1 FROM receipts WHERE image_path = ? AND user_id = ? LIMIT 1').get(`/uploads/${safeName}`, userId);
      if (!owned) return res.status(403).json({ error: 'この画像に対するOCR権限がありません' });
    }

    let ocrInputPath = fullPath;
    const rawBuf = fs.readFileSync(fullPath);
    if (rawBuf.subarray(0, 8).toString('ascii') === 'RMENC101') {
      const decBuf = decryptDataBuffer(rawBuf, 'file');
      tempOcrFile = path.join(DATA_DIR, `.ocr_tmp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${path.extname(safeName) || '.jpg'}`);
      fs.writeFileSync(tempOcrFile, decBuf);
      ocrInputPath = tempOcrFile;
    }

    const s = getAppSettings(), uPrefs = getUserSettings(userId);
    const targetEngine = ['transformers', 'tesseract'].includes(engine) ? engine : s.ocrEngine;
    const knownStores = db.prepare('SELECT DISTINCT store FROM receipts WHERE user_id = ?').all(userId).map((r) => r.store).filter(Boolean);
    const knownItems = db.prepare('SELECT DISTINCT i.name FROM items i INNER JOIN receipts r ON i.receipt_id = r.id WHERE r.user_id = ?').all(userId).map((r) => r.name).filter(Boolean);
    const candidateMid = cleanStr(reqModelId || '', 120);
    const isValidMid = candidateMid && (FREE_MODEL_CATALOG.some((m) => m.id === candidateMid) || candidateMid.startsWith('onnx-community/') || candidateMid.startsWith('Xenova/'));
    const activeModelId = isValidMid ? candidateMid : cleanStr(s.ocrModelId || FREE_MODEL_CATALOG[0].id, 120);
    const result = await withTimeout(recognizeReceipt(ocrInputPath, targetEngine, { modelId: activeModelId, maxSide: Number(s.ocrMaxSide) || 1260, categories: uPrefs.categories, paymentMethods: uPrefs.paymentMethods, knownStores, knownItems }), OCR_TIMEOUT_MS, 'OCR解析');
    if (tempOcrFile) { try { fs.unlinkSync(tempOcrFile); } catch {} }
    res.json(result);
  } catch (err) {
    if (tempOcrFile) { try { fs.unlinkSync(tempOcrFile); } catch {} }
    console.error('[OCR Error]', err.message);
    res.status(500).json({ error: err.message || 'OCR解析に失敗しました' });
  }
});

app.post('/api/ai-menu', requireAuth, heavyAiLimiter, async (req, res) => {
  try {
    const { ingredients, prefs } = req.body || {};
    if (!Array.isArray(ingredients) || ingredients.length > 30) return res.status(400).json({ error: '食材リストの形式が不正です' });
    const sanitizedIngredients = ingredients.map((x) => cleanStr(x, 60)).filter(Boolean);
    const result = await withTimeout(generateMenuCandidates(sanitizedIngredients, prefs || {}), OCR_TIMEOUT_MS, 'メニュー候補生成');
    res.json(result);
  } catch (err) { res.status(400).json({ error: err.message || 'メニュー候補の生成に失敗しました' }); }
});

app.post('/api/ai-diagnose', requireAuth, heavyAiLimiter, async (req, res) => {
  try {
    const userId = resolveUserId(req), { period, mode = 'month' } = req.body || {};
    const validMode = ['month', 'year', 'all'].includes(mode) ? mode : 'month';
    const result = await withTimeout(diagnoseHousehold({ period: cleanStr(period, 10), mode: validMode, receipts: getAllReceipts(userId), incomes: db.prepare('SELECT * FROM incomes WHERE user_id = ?').all(userId), settings: getUserSettings(userId) }), OCR_TIMEOUT_MS, '家計診断');
    res.json(result);
  } catch (err) { console.error('[AI Diagnose Error]', err.message); res.status(500).json({ error: err.message || 'AI家計診断に失敗しました' }); }
});

// --- レシート・ゴミ箱・棚卸しアーカイブ API ---
app.get('/api/receipts', requireAuth, (req, res) => { res.json(getAllReceipts(resolveUserId(req))); });

app.post('/api/receipts', requireAuth, (req, res) => {
  const userId = resolveUserId(req), receipt = req.body, cleanStore = cleanStr(receipt?.store, 80);
  if (!receipt || !cleanStore || !Array.isArray(receipt.items)) return res.status(400).json({ error: '入力データが不正です' });
  const normalizedItems = receipt.items.filter((i) => cleanStr(i?.name, 100) !== '');
  if (!receipt.isDraft && normalizedItems.length === 0) return res.status(400).json({ error: '商品名を1つ以上入力してください' });
  receipt.id = `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  receipt.userId = userId; receipt.store = cleanStore; receipt.items = normalizedItems;
  insertReceiptTx(receipt); broadcastUpdate('all', userId); res.status(201).json(receipt);
});

app.put('/api/receipts/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req), { id } = req.params;
  const existing = db.prepare('SELECT image_path FROM receipts WHERE id = ? AND user_id = ?').get(id, userId);
  if (!existing) return res.status(404).json({ error: 'レシートが見つかりません' });
  const cleanStore = cleanStr(req.body?.store, 80);
  if (!cleanStore || !Array.isArray(req.body?.items)) return res.status(400).json({ error: '入力データが不正です' });
  updateReceiptTx(id, { ...req.body, store: cleanStore, userId }, userId);
  const savedRow = db.prepare('SELECT image_path FROM receipts WHERE id = ? AND user_id = ?').get(id, userId);
  if (existing.image_path && existing.image_path !== (savedRow?.image_path || '')) deleteImageFileIfUnused(existing.image_path);
  broadcastUpdate('all', userId); res.json({ ok: true });
});

app.delete('/api/receipts/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req), { id } = req.params;
  const allForUser = getAllReceipts(userId);
  const target = allForUser.find((r) => r.id === id);
  if (target) {
    moveToTrash(userId, 'receipt', target);
    db.prepare('DELETE FROM receipts WHERE id = ? AND user_id = ?').run(id, userId);
    writeAuditLog(req, 'RECEIPT_DELETE', `[${userId}] ${target.date} ${target.store}（ゴミ箱へ移動）`);
  }
  broadcastUpdate('receipts', userId); res.json({ ok: true });
});

app.get('/api/trash', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const rows = db.prepare('SELECT * FROM deleted_trash WHERE user_id = ? ORDER BY deleted_at DESC LIMIT 100').all(userId);
  res.json(rows.map((r) => {
    let payload = {};
    try { payload = JSON.parse(r.payload_json); } catch {}
    return { id: r.id, kind: r.kind, deletedAt: r.deleted_at, payload };
  }));
});

app.post('/api/trash/:id/restore', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const tid = cleanStr(req.params.id, 60);
  const row = db.prepare('SELECT * FROM deleted_trash WHERE id = ? AND user_id = ?').get(tid, userId);
  if (!row) return res.status(404).json({ error: 'ゴミ箱データが見つかりません' });
  let payload = {};
  try { payload = JSON.parse(row.payload_json); } catch {}
  if (row.kind === 'receipt' && payload.id) {
    const restored = { ...payload, id: payload.id || `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, userId };
    insertReceiptTx(restored);
  } else if (row.kind === 'income' && payload.title) {
    db.prepare('INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(payload.id || `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, userId, payload.date || getTodayJST(), payload.title, payload.category || '給与・バイト', clampInt(payload.amount, 0, 1000000000, 0), payload.receiver || '自分', encryptFieldText(payload.memo || ''));
  }
  db.prepare('DELETE FROM deleted_trash WHERE id = ? AND user_id = ?').run(tid, userId);
  writeAuditLog(req, 'TRASH_RESTORE', `[${userId}] ゴミ箱から復元 (${row.kind})`);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

app.delete('/api/trash/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const tid = cleanStr(req.params.id, 60);
  const row = db.prepare('SELECT * FROM deleted_trash WHERE id = ? AND user_id = ?').get(tid, userId);
  if (row && row.kind === 'receipt') {
    try { const p = JSON.parse(row.payload_json); if (p.imagePath) deleteImageFileIfUnused(p.imagePath); } catch {}
  }
  db.prepare('DELETE FROM deleted_trash WHERE id = ? AND user_id = ?').run(tid, userId);
  broadcastUpdate('all', userId);
  res.json({ ok: true });
});

app.post('/api/items/archive-finished', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const info = db.prepare(`
    DELETE FROM items
    WHERE status IN ('consumed', 'wasted')
      AND receipt_id IN (SELECT id FROM receipts WHERE user_id = ?)
  `).run(userId);
  writeAuditLog(req, 'ITEMS_ARCHIVE_CLEANUP', `[${userId}] 消費済・廃棄済の期限管理明細 ${info.changes}件を整理`);
  broadcastUpdate('receipts', userId);
  res.json({ ok: true, deleted: info.changes });
});

app.patch('/api/receipts/:receiptId/items/:itemId', requireAuth, (req, res) => {
  const userId = resolveUserId(req), { receiptId, itemId } = req.params, { status, delta } = req.body || {};
  if (!db.prepare('SELECT id FROM receipts WHERE id = ? AND user_id = ?').get(receiptId, userId)) return res.status(404).json({ error: 'レシートが見つかりません' });
  const current = db.prepare('SELECT qty, remaining_qty, status FROM items WHERE id = ? AND receipt_id = ?').get(itemId, receiptId);
  if (!current) return res.status(404).json({ error: '商品が見つかりません' });
  const baseQty = Math.max(1, Number(current.qty) || 1), curRem = current.remaining_qty !== null && current.remaining_qty !== undefined ? Number(current.remaining_qty) : baseQty;
  if (typeof delta === 'number' && Number.isFinite(delta) && delta !== 0) {
    const nextRem = Math.max(0, curRem + clampInt(delta, -1000, 1000, 0)), nextStatus = nextRem <= 0 ? 'consumed' : 'active';
    db.prepare('UPDATE items SET remaining_qty = ?, status = ? WHERE id = ? AND receipt_id = ?').run(nextRem, nextStatus, itemId, receiptId);
    broadcastUpdate('receipts', userId); return res.json({ ok: true, remainingQty: nextRem, status: nextStatus });
  }
  if (!['active', 'consumed', 'wasted'].includes(status)) return res.status(400).json({ error: '不正なステータスです' });
  const nextRem = status === 'active' ? baseQty : 0;
  db.prepare('UPDATE items SET status = ?, remaining_qty = ? WHERE id = ? AND receipt_id = ?').run(status, nextRem, itemId, receiptId);
  broadcastUpdate('receipts', userId); res.json({ ok: true, remainingQty: nextRem, status });
});

// --- インポートドライラン＆重複検知＆実行 ---
function analyzeImportPayload(data, userId) {
  const receiptList = Array.isArray(data) ? data : (Array.isArray(data?.receipts) ? data.receipts : null);
  const incomeList = Array.isArray(data?.incomes) ? data.incomes : [];
  const stockList = Array.isArray(data?.stocks) ? data.stocks : [];
  const goalList = Array.isArray(data?.goals) ? data.goals : [];
  if (!receiptList || receiptList.length > 5000) return { error: 'JSONフォーマットが不正、または件数が上限を超えています' };
  const totalImportItems = receiptList.reduce((acc, r) => acc + (Array.isArray(r?.items) ? r.items.length : 0), 0);
  if (totalImportItems > 30000) return { error: 'インポート明細数が上限（30,000件）を超えています' };

  const uPrefs = getUserSettings(userId);
  const knownCats = new Set(uPrefs.categories || DEFAULT_USER_PREFS.categories);
  const knownPays = new Set(uPrefs.paymentMethods || DEFAULT_USER_PREFS.paymentMethods);
  const existingReceipts = getAllReceipts(userId);
  const existingSignatures = new Set(existingReceipts.map((er) => `${er.date}|${er.store}|${er.manualTotal ?? ''}`));
  const unknownCategories = new Set(), unknownPayments = new Set();
  let newReceipts = 0, updateReceipts = 0, likelyDuplicates = 0;

  for (const r of receiptList) {
    if (!r || typeof r !== 'object' || !cleanStr(r.store, 80)) continue;
    const rid = cleanStr(r.id, 40);
    if (rid && db.prepare('SELECT 1 FROM receipts WHERE id = ? AND user_id = ?').get(rid, userId)) updateReceipts++;
    else {
      newReceipts++;
      const sig = `${cleanStr(r.date, 10)}|${cleanStr(r.store, 80)}|${r.manualTotal ?? ''}`;
      if (existingSignatures.has(sig)) likelyDuplicates++;
    }
    if (r.paymentMethod && !knownPays.has(cleanStr(r.paymentMethod, 30))) unknownPayments.add(cleanStr(r.paymentMethod, 30));
    for (const it of (r.items || [])) {
      if (it?.category && !knownCats.has(cleanStr(it.category, 30))) unknownCategories.add(cleanStr(it.category, 30));
    }
  }

  return {
    validReceipts: newReceipts + updateReceipts,
    newReceipts,
    updateReceipts,
    likelyDuplicates,
    incomesCount: incomeList.length,
    stocksCount: stockList.length,
    goalsCount: goalList.length,
    unknownCategories: [...unknownCategories],
    unknownPayments: [...unknownPayments]
  };
}

app.post('/api/import/dry-run', requireAdmin, (req, res) => {
  const userId = resolveUserId(req);
  const summary = analyzeImportPayload(req.body?.data, userId);
  if (summary.error) return res.status(400).json(summary);
  res.json({ ok: true, ...summary });
});

app.post('/api/import', requireAdmin, (req, res) => {
  const userId = resolveUserId(req), { mode, data } = req.body || {};
  const validMode = mode === 'overwrite' ? 'overwrite' : 'merge';
  const check = analyzeImportPayload(data, userId);
  if (check.error) return res.status(400).json({ error: check.error });

  const receiptList = Array.isArray(data) ? data : data.receipts;
  const incomeList = Array.isArray(data?.incomes) ? data.incomes : [];
  const stockList = Array.isArray(data?.stocks) ? data.stocks : [];
  const goalList = Array.isArray(data?.goals) ? data.goals : [];

  const runImport = db.transaction(() => {
    if (validMode === 'overwrite') {
      db.prepare('DELETE FROM receipts WHERE user_id = ?').run(userId);
      if (incomeList.length > 0) db.prepare('DELETE FROM incomes WHERE user_id = ?').run(userId);
      if (stockList.length > 0) db.prepare('DELETE FROM stock_items WHERE user_id = ?').run(userId);
      if (goalList.length > 0) db.prepare('DELETE FROM savings_goals WHERE user_id = ?').run(userId);
    }
    for (const r of receiptList) {
      if (!r || typeof r !== 'object' || !cleanStr(r.store, 80)) continue;
      const id = cleanStr(r.id, 40) || `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      if (db.prepare('SELECT id FROM receipts WHERE id = ? AND user_id = ?').get(id, userId)) updateReceiptTx(id, { ...r, id }, userId);
      else insertReceiptTx({ ...r, id, userId });
    }
    const upsertInc = db.prepare('INSERT INTO incomes (id, user_id, date, title, category, amount, receiver, memo) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET date = excluded.date, title = excluded.title, category = excluded.category, amount = excluded.amount, receiver = excluded.receiver, memo = excluded.memo');
    for (const inc of incomeList.slice(0, 5000)) {
      if (!inc || typeof inc !== 'object') continue;
      upsertInc.run(cleanStr(inc.id, 40) || `inc_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, userId, isValidDateStr(inc.date) ? inc.date : getTodayJST(), cleanStr(inc.title, 80) || '収入', cleanStr(inc.category, 30) || '給与・バイト', clampInt(inc.amount, 0, 1000000000, 0), cleanStr(inc.receiver, 30) || '自分', encryptFieldText(cleanStr(inc.memo, 200)));
    }
    const upsertStk = db.prepare('INSERT INTO stock_items (id, user_id, name, category, storage, level, note) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category, storage = excluded.storage, level = excluded.level, note = excluded.note');
    for (const st of stockList.slice(0, 2000)) {
      if (!st || typeof st !== 'object') continue;
      upsertStk.run(cleanStr(st.id, 40) || `stk_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, userId, cleanStr(st.name, 80) || '常備品', cleanStr(st.category, 30) || '日用品', cleanStr(st.storage, 20) || '常温', ['full', 'low', 'empty'].includes(st.level) ? st.level : 'full', cleanStr(st.note, 150));
    }
    const upsertGoal = db.prepare('INSERT INTO savings_goals (id, user_id, title, target_amount, saved_amount, deadline, memo) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, target_amount = excluded.target_amount, saved_amount = excluded.saved_amount, deadline = excluded.deadline, memo = excluded.memo');
    for (const g of goalList.slice(0, 1000)) {
      if (!g || typeof g !== 'object') continue;
      upsertGoal.run(cleanStr(g.id, 40) || `goal_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`, userId, cleanStr(g.title, 60) || '貯金目標', clampInt(g.target_amount ?? g.targetAmount, 0, 1000000000, 0), clampInt(g.saved_amount ?? g.savedAmount, 0, 1000000000, 0), g.deadline && isValidDateStr(g.deadline) ? g.deadline : '', encryptFieldText(cleanStr(g.memo, 200)));
    }
  });
  runImport();
  writeAuditLog(req, 'DATA_IMPORT', `[${userId}] モード=${validMode} レシート=${check.validReceipts}件 収入=${incomeList.length}件`);
  broadcastUpdate('all', userId); res.json({ ok: true });
});

app.delete('/api/receipts', requireAdmin, async (req, res) => {
  if (!verifyAdminReauth(req)) return res.status(401).json({ error: '再認証用の管理パスワードが正しくありません' });
  const snapName = await runBackup('pre_reset').catch(() => '');
  const userId = resolveUserId(req);
  const reason = cleanStr(req.body?.reason, 120);
  const imgs = db.prepare("SELECT image_path FROM receipts WHERE user_id = ? AND image_path != ''").all(userId);
  db.prepare('DELETE FROM receipts WHERE user_id = ?').run(userId);
  db.prepare('DELETE FROM incomes WHERE user_id = ?').run(userId);
  for (const r of imgs) deleteImageFileIfUnused(r.image_path);
  writeAuditLog(req, 'DATA_RESET_ALL', `[${userId}] 全レシート・全収入データを削除${snapName ? ` [事前退避:${snapName}]` : ''}${reason ? `（理由: ${reason}）` : ''}`);
  broadcastUpdate('all', userId); res.json({ ok: true, snapshot: snapName });
});

// --- 買い物リスト API ---
app.get('/api/shopping', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  res.json(db.prepare('SELECT * FROM shopping_list WHERE user_id = ? ORDER BY checked ASC, CASE priority WHEN \'high\' THEN 1 WHEN \'normal\' THEN 2 ELSE 3 END, created_at DESC').all(userId).map((r) => ({ ...r, checked: Boolean(r.checked) })));
});

app.post('/api/shopping', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  const { janCode = '', name, note = '', targetPrice = null, priority = 'normal', plannedDate = '', assignee = '', category = 'その他', storage = '冷蔵', qty = 1 } = req.body || {};
  const cleanName = cleanStr(name, 80);
  if (!cleanName) return res.status(400).json({ error: '商品名を入力してください' });
  const id = `s_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const tp = targetPrice === '' || targetPrice === null || targetPrice === undefined || isNaN(Number(targetPrice)) ? null : clampInt(targetPrice, 0, 10000000, 0);
  const prio = ['high', 'normal', 'low'].includes(priority) ? priority : 'normal';
  const pDate = plannedDate && isValidDateStr(plannedDate) ? plannedDate : '';
  db.prepare('INSERT INTO shopping_list (id, user_id, jan_code, name, note, target_price, priority, planned_date, assignee, category, storage, qty, checked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)')
    .run(id, userId, cleanStr(janCode, 32), cleanName, cleanStr(note, 150), tp, prio, pDate, cleanStr(assignee, 30), cleanStr(category, 30) || 'その他', cleanStr(storage, 20) || '冷蔵', clampInt(qty, 1, 9999, 1));
  broadcastUpdate('shopping', userId); res.status(201).json({ id });
});

app.patch('/api/shopping/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req), { id } = req.params, { checked, qty, assignee } = req.body || {};
  if (typeof checked === 'boolean') db.prepare('UPDATE shopping_list SET checked = ? WHERE id = ? AND user_id = ?').run(checked ? 1 : 0, id, userId);
  if (qty !== undefined) db.prepare('UPDATE shopping_list SET qty = ? WHERE id = ? AND user_id = ?').run(clampInt(qty, 1, 9999, 1), id, userId);
  if (assignee !== undefined) db.prepare('UPDATE shopping_list SET assignee = ? WHERE id = ? AND user_id = ?').run(cleanStr(assignee, 30), id, userId);
  broadcastUpdate('shopping', userId); res.json({ ok: true });
});

app.delete('/api/shopping/:id', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  db.prepare('DELETE FROM shopping_list WHERE id = ? AND user_id = ?').run(req.params.id, userId);
  broadcastUpdate('shopping', userId); res.json({ ok: true });
});

app.delete('/api/shopping', requireAuth, (req, res) => {
  const userId = resolveUserId(req);
  if (req.query.onlyChecked === '1') db.prepare('DELETE FROM shopping_list WHERE checked = 1 AND user_id = ?').run(userId);
  else db.prepare('DELETE FROM shopping_list WHERE user_id = ?').run(userId);
  broadcastUpdate('shopping', userId); res.json({ ok: true });
});

// --- フルバックアップ・自動検証・外部転送・差分プレビュー・リストア ---
function encryptBufferAesGcm(plainBuf, passphrase) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12), key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  return Buffer.concat([Buffer.from('RMBKENC1', 'ascii'), salt, iv, cipher.getAuthTag(), encrypted]);
}

function decryptBufferAesGcm(encBuf, passphrase) {
  if (encBuf.subarray(0, 8).toString('ascii') !== 'RMBKENC1') return encBuf;
  const salt = encBuf.subarray(8, 24), iv = encBuf.subarray(24, 36), authTag = encBuf.subarray(36, 52), ciphertext = encBuf.subarray(52);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const gzipAsync = require('util').promisify(zlib.gzip);
async function buildFullArchiveBuffer(rawDbPath) {
  const dbBytes = await fs.promises.readFile(rawDbPath), uploadsObj = {};
  for (const fname of await fs.promises.readdir(UPLOAD_DIR)) {
    const safeName = path.basename(fname), full = path.join(UPLOAD_DIR, safeName);
    if ((await fs.promises.stat(full)).isFile()) uploadsObj[safeName] = (await fs.promises.readFile(full)).toString('base64');
  }
  const gz = await gzipAsync(Buffer.from(JSON.stringify({ version: 1, createdAt: new Date().toISOString(), dbBase64: dbBytes.toString('base64'), uploads: uploadsObj }), 'utf8'));
  return Buffer.concat([Buffer.from('RMBKARC1', 'ascii'), gz]);
}

function inspectBackupFile(filename, passphraseInput = '') {
  const safeName = path.basename(String(filename || ''));
  const fullPath = path.join(BACKUP_DIR, safeName);
  if (!safeName || safeName !== filename || !fs.existsSync(fullPath)) return { error: 'バックアップファイルが見つかりません' };
  const passphrase = String(passphraseInput || BACKUP_ENCRYPT_KEY || '').trim();
  let buf = fs.readFileSync(fullPath);
  const wasEncrypted = buf.subarray(0, 8).toString('ascii') === 'RMBKENC1';
  if (wasEncrypted) {
    if (!passphrase) return { error: '暗号化バックアップの復号鍵（パスフレーズ）が必要です' };
    try { buf = decryptBufferAesGcm(buf, passphrase); } catch { return { error: '復号に失敗しました。暗号鍵が正しくないかデータが破損しています。' }; }
  }

  const stageDb = path.join(DATA_DIR, `.verify_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.db`);
  let imageCount = 0, archiveCreatedAt = '';
  try {
    if (buf.subarray(0, 8).toString('ascii') === 'RMBKARC1') {
      const archive = JSON.parse(zlib.gunzipSync(buf.subarray(8)).toString('utf8'));
      if (!archive || typeof archive.dbBase64 !== 'string') return { error: 'アーカイブ形式が不正です' };
      archiveCreatedAt = archive.createdAt || '';
      imageCount = Object.keys(archive.uploads || {}).length;
      fs.writeFileSync(stageDb, Buffer.from(archive.dbBase64, 'base64'));
    } else if (buf.subarray(0, 15).toString('ascii') === 'SQLite format 3') {
      fs.writeFileSync(stageDb, buf);
    } else {
      return { error: '認識できないバックアップデータ形式です' };
    }
    const tempDb = new Database(stageDb, { readonly: true });
    const check = tempDb.pragma('integrity_check');
    const rCount = tempDb.prepare('SELECT COUNT(*) AS c FROM receipts').get().c;
    const iCount = tempDb.prepare('SELECT COUNT(*) AS c FROM incomes').get().c;
    const curRCount = db.prepare('SELECT COUNT(*) AS c FROM receipts').get().c;
    const curICount = db.prepare('SELECT COUNT(*) AS c FROM incomes').get().c;
    tempDb.close();
    const ok = Array.isArray(check) && check.length === 1 && String(check[0]?.integrity_check || '').toLowerCase() === 'ok';
    if (!ok) return { error: 'SQLite整合性チェックに失敗しました' };
    return { ok: true, filename: safeName, wasEncrypted, imageCount, archiveCreatedAt, receiptsCount: rCount, incomesCount: iCount, currentReceiptsCount: curRCount, currentIncomesCount: curICount, stageDbPath: stageDb };
  } catch (err) {
    try { fs.unlinkSync(stageDb); } catch {}
    return { error: `検証エラー: ${err.message}` };
  }
}

function mirrorBackupToExternalDir(fileName, buf) {
  if (!BACKUP_MIRROR_DIR) return false;
  try {
    fs.mkdirSync(BACKUP_MIRROR_DIR, { recursive: true });
    const out = path.join(BACKUP_MIRROR_DIR, fileName);
    fs.writeFileSync(out, buf);
    hardenFilePermissions(out);
    return true;
  } catch (err) {
    console.warn('[Backup Mirror Warning]', err.message);
    return false;
  }
}

async function runBackup(prefix = 'receipts') {
  fs.mkdirSync(BACKUP_DIR, { recursive: true }); hardenDirPermissions(BACKUP_DIR); runDbIntegrityCheck();
  const now = new Date();
  const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
  const rawDbTemp = path.join(BACKUP_DIR, `.tmp_${prefix}_${stamp}.db`);
  await db.backup(rawDbTemp);
  let finalBuf = await buildFullArchiveBuffer(rawDbTemp);
  try { fs.unlinkSync(rawDbTemp); } catch {}
  let finalName = `${prefix}_${stamp}.rmbak`;
  if (BACKUP_ENCRYPT_KEY) { finalBuf = encryptBufferAesGcm(finalBuf, BACKUP_ENCRYPT_KEY); finalName = `${finalName}.enc`; }
  const outPath = path.join(BACKUP_DIR, finalName);
  fs.writeFileSync(outPath, finalBuf); hardenFilePermissions(outPath);

  const verified = inspectBackupFile(finalName, BACKUP_ENCRYPT_KEY);
  if (verified.stageDbPath) { try { fs.unlinkSync(verified.stageDbPath); } catch {} }
  if (verified.error) {
    try { fs.unlinkSync(outPath); } catch {}
    throw new Error(`作成したバックアップの自動検証に失敗しました: ${verified.error}`);
  }

  mirrorBackupToExternalDir(finalName, finalBuf);

  const files = fs.readdirSync(BACKUP_DIR).filter((f) => !f.startsWith('.tmp_') && (f.endsWith('.db') || f.endsWith('.enc') || f.endsWith('.rmbak'))).sort().reverse();
  files.slice(BACKUP_MAX_FILES).forEach((f) => { try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch {} });
  return finalName;
}

app.post('/api/admin/backup', requireAdmin, async (req, res) => {
  try { const filename = await runBackup(); writeAuditLog(req, 'BACKUP_CREATE', `${filename} (自動検証OK)`); res.json({ ok: true, filename, verified: true, mirrored: Boolean(BACKUP_MIRROR_DIR) }); }
  catch (err) { console.error('[Backup Error]', err.message); res.status(500).json({ error: err.message || 'バックアップに失敗しました' }); }
});

app.get('/api/admin/backups/:filename', requireAdmin, (req, res) => {
  const safeName = path.basename(String(req.params.filename || '')), fullPath = path.join(BACKUP_DIR, safeName);
  const validExt = safeName.endsWith('.db') || safeName.endsWith('.enc') || safeName.endsWith('.rmbak');
  if (!validExt || safeName !== req.params.filename || !fs.existsSync(fullPath)) return res.status(404).json({ error: 'バックアップファイルが見つかりません' });
  writeAuditLog(req, 'BACKUP_DOWNLOAD', safeName);
  res.download(fullPath, safeName);
});

app.post('/api/admin/backups/verify', requireAdmin, (req, res) => {
  const info = inspectBackupFile(req.body?.filename, req.body?.passphrase);
  if (info.stageDbPath) { try { fs.unlinkSync(info.stageDbPath); } catch {} delete info.stageDbPath; }
  if (info.error) return res.status(400).json(info);
  writeAuditLog(req, 'BACKUP_VERIFY', `${info.filename} (レシート=${info.receiptsCount}件 / 画像=${info.imageCount}枚)`);
  res.json(info);
});

app.post('/api/admin/restore', requireAdmin, async (req, res) => {
  if (!verifyAdminReauth(req)) return res.status(401).json({ error: '再認証用の管理パスワードが正しくありません' });
  const info = inspectBackupFile(req.body?.filename, req.body?.passphrase);
  if (info.error) {
    if (info.stageDbPath) { try { fs.unlinkSync(info.stageDbPath); } catch {} }
    return res.status(400).json({ error: info.error });
  }
  const snapName = await runBackup('pre_restore').catch(() => '');
  const reason = cleanStr(req.body?.reason, 120);
  try {
    const buf = decryptBufferAesGcm(fs.readFileSync(path.join(BACKUP_DIR, info.filename)), String(req.body?.passphrase || BACKUP_ENCRYPT_KEY || '').trim());
    if (buf.subarray(0, 8).toString('ascii') === 'RMBKARC1') {
      const archive = JSON.parse(zlib.gunzipSync(buf.subarray(8)).toString('utf8'));
      if (archive.uploads && typeof archive.uploads === 'object') {
        for (const [imgName, b64] of Object.entries(archive.uploads)) {
          const imgOut = path.join(UPLOAD_DIR, path.basename(imgName));
          fs.writeFileSync(imgOut, Buffer.from(String(b64 || ''), 'base64'));
          hardenFilePermissions(imgOut);
        }
      }
    }
    const liveRestore = new Database(info.stageDbPath);
    await liveRestore.backup(DB_PATH);
    liveRestore.close();
    try { fs.unlinkSync(info.stageDbPath); } catch {}
    ['', '-wal', '-shm'].forEach((suffix) => { const p = `${DB_PATH}${suffix}`; if (fs.existsSync(p)) hardenFilePermissions(p); });
    writeAuditLog(req, 'BACKUP_RESTORE', `ファイル=${info.filename}${snapName ? ` [事前退避:${snapName}]` : ''}${reason ? `（理由: ${reason}）` : ''}`);
    broadcastUpdate('all');
    res.json({ ok: true, message: 'バックアップからDBと画像を復元しました。' });
  } catch (err) {
    try { fs.unlinkSync(info.stageDbPath); } catch {}
    console.error('[Restore Error]', err.message);
    res.status(500).json({ error: err.message || 'リストア処理に失敗しました' });
  }
});

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: '送信データサイズが上限を超えています' });
  console.error('[Unhandled Error]', err?.message || err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'サーバー内部エラーが発生しました' });
});

cron.schedule('15 0 * * *', () => { processRecurringExpenses(false); processRecurringIncomes(false); cleanupStaleUnlinkedUploads(); pruneAuditLogs(); runDbIntegrityCheck(); });
if (cron.validate(BACKUP_CRON)) cron.schedule(BACKUP_CRON, () => runBackup().catch((e) => console.error('[Cron Backup Error]', e.message)));

processRecurringExpenses(false); processRecurringIncomes(false); cleanupStaleUnlinkedUploads();

function getLanAddresses() {
  const nets = os.networkInterfaces(), addresses = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) { if (net.family === 'IPv4' && !net.internal) addresses.push(net.address); }
  }
  return addresses;
}

const server = app.listen(PORT, BIND_HOST, () => {
  const s = getAppSettings();
  console.log('==========================================');
  console.log('レシート＆賞味期限管理サーバー 起動');
  console.log(`バインドホスト       : ${BIND_HOST}:${PORT}`);
  console.log(`ローカルアクセス     : http://localhost:${PORT}`);
  getLanAddresses().forEach((ip) => console.log(`他端末アクセス       : http://${ip}:${PORT}`));
  console.log(`Webログイン認証      : ${s.requireAppAuth ? '有効 (scryptハッシュ認証)' : '無効'}`);
  console.log(`2段階認証 (TOTP)     : ${s.totpEnabled ? '有効' : '無効'}`);
  console.log(`パスワード最低長     : ${MIN_PASSWORD_LENGTH}文字 / 履歴制限:${PASSWORD_HISTORY_LIMIT}世代`);
  console.log(`セキュリティプロファイル: ${SECURITY_PROFILE} / 保存時暗号化: 画像=${FILE_ENC_SECRET ? '有効' : '無効'}, メモ=${FIELD_ENC_SECRET ? '有効' : '無効'}`);
  console.log(`バックアップ先       : ${BACKUP_DIR} (最大${BACKUP_MAX_FILES}世代 / 暗号化:${BACKUP_ENCRYPT_KEY ? '有効' : '無効'}${BACKUP_MIRROR_DIR ? ' / 外部ミラー有効' : ''})`);
  if (ALLOWED_IPS.size > 0) console.log(`IP許可リスト         : ${[...ALLOWED_IPS].join(', ')}`);
  if (usingEphemeralSecretWarning) console.warn('[Security Warning] SESSION_SECRET が未設定または32文字未満です。本番運用時は32文字以上のランダム値を .env に設定してください。');
  if (hasWeakDefaultCredentials()) console.warn('[Security Warning] 初期パスワードのまま運用されています。管理画面または.envから必ず変更してください。');
  console.log('==========================================');
});

function shutdownGracefully(sig) {
  console.log(`\n[Shutdown] ${sig} を受信しました。安全に終了します...`);
  for (const client of sseClients) { try { client.res.end(); } catch {} }
  server.close(() => { try { db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdownGracefully('SIGINT'));
process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
