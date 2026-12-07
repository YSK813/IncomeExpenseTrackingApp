require('dotenv').config();
const express = require('express');
const Database = require('better-sqlite3');
const multer = require('multer');
const cron = require('node-cron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { recognizeReceipt, suggestRecipes } = require('./ocr');

const app = express();
const PORT = process.env.PORT || 3000;
const ENV_APP_PASSWORD = (process.env.APP_PIN || '1234').trim();
const ENV_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || 'admin1234').trim();
const NOTIFY_CRON = process.env.NOTIFY_CRON || '0 8 * * *';
const BACKUP_CRON = process.env.BACKUP_CRON || '0 3 * * *';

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
    date TEXT NOT NULL,
    store TEXT NOT NULL,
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
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    receipt_id TEXT NOT NULL,
    name TEXT NOT NULL,
    unit_price INTEGER DEFAULT 0,
    qty INTEGER DEFAULT 1,
    tax_mode TEXT DEFAULT 'inc',
    discount_val INTEGER DEFAULT 0,
    discount_type TEXT DEFAULT 'yen',
    category TEXT DEFAULT 'その他',
    storage TEXT DEFAULT '冷蔵',
    expiry_date TEXT DEFAULT '',
    status TEXT DEFAULT 'active',
    FOREIGN KEY (receipt_id) REFERENCES receipts(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS shopping_list (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT DEFAULT 'その他',
    storage TEXT DEFAULT '冷蔵',
    qty INTEGER DEFAULT 1,
    checked INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_items_receipt ON items(receipt_id);
  CREATE INDEX IF NOT EXISTS idx_items_expiry ON items(expiry_date);
`);

// 既存DBマイグレーション
const existingCols = new Set(db.prepare('PRAGMA table_info(receipts)').all().map((c) => c.name));
const migrations = [
  ['payment_method', "TEXT DEFAULT '現金'"],
  ['overall_discount', 'INTEGER DEFAULT 0'],
  ['overall_discount_reason', "TEXT DEFAULT ''"],
  ['tax_type', "TEXT DEFAULT '内税'"],
  ['tax8_base', 'INTEGER'],
  ['tax8_amount', 'INTEGER'],
  ['tax10_base', 'INTEGER'],
  ['tax10_amount', 'INTEGER']
];
for (const [col, def] of migrations) {
  if (!existingCols.has(col)) {
    db.exec(`ALTER TABLE receipts ADD COLUMN ${col} ${def}`);
  }
}

// --- アプリ設定管理 ---
const DEFAULT_SETTINGS = {
  requireAppAuth: true,
  appPassword: ENV_APP_PASSWORD,
  adminPassword: ENV_ADMIN_PASSWORD,
  categories: ['生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍', '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', 'その他'],
  paymentMethods: ['現金', 'クレジットカード', 'PayPay・QR決済', '電子マネー・交通系IC', 'デビットカード', 'ポイント・商品券', 'その他'],
  storages: ['冷蔵', '冷凍', '常温'],
  defaultPayment: '現金',
  defaultTaxType: '内税',
  expiryWarnDays: 3,
  monthlyBudget: 50000,
  ocrEngine: 'transformers',
  ocrMaxSide: Number(process.env.OCR_MAX_IMAGE_SIDE || 1260),
  ocrAutoRun: true,
  discordWebhook: (process.env.DISCORD_WEBHOOK_URL || '').trim(),
  notifyDays: Number(process.env.NOTIFY_DAYS ?? 3),
  notifyShopping: false
};

function getAppSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const stored = {};
  for (const r of rows) {
    try { stored[r.key] = JSON.parse(r.value); } catch { stored[r.key] = r.value; }
  }
  return { ...DEFAULT_SETTINGS, ...stored };
}

function getPublicSettings() {
  const s = getAppSettings();
  return {
    categories: s.categories,
    paymentMethods: s.paymentMethods,
    storages: s.storages,
    defaultPayment: s.defaultPayment,
    defaultTaxType: s.defaultTaxType,
    expiryWarnDays: Number(s.expiryWarnDays) || 3,
    monthlyBudget: Math.max(0, Number(s.monthlyBudget) || 0),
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

// --- SSE（リアルタイム同期） ---
const sseClients = new Set();

function broadcastUpdate(type = 'all') {
  const payload = `data: ${JSON.stringify({ type, ts: Date.now() })}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

// --- 認証 ---
function getAppAuthToken() {
  const pw = String(getAppSettings().appPassword || ENV_APP_PASSWORD);
  return crypto.createHash('sha256').update(`receipt-app:${pw}`).digest('hex');
}

function getAdminToken() {
  const pw = String(getAppSettings().adminPassword || ENV_ADMIN_PASSWORD);
  return crypto.createHash('sha256').update(`receipt-admin:${pw}`).digest('hex');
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
  return parseCookies(req).rm_auth === getAppAuthToken();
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

// --- Multer ---
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic'].includes(ext) ? ext : '.jpg';
    cb(null, `rcpt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${safeExt}`);
  }
});
const upload = multer({
  storage,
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

// --- 認証API ---
app.get('/api/auth/status', (req, res) => {
  const s = getAppSettings();
  res.json({
    authRequired: Boolean(s.requireAppAuth),
    authenticated: isAuthenticated(req),
    isAdmin: isAdminAuthenticated(req)
  });
});

app.post('/api/auth/login', (req, res) => {
  const s = getAppSettings();
  if (!s.requireAppAuth) return res.json({ ok: true });
  const { password } = req.body || {};
  const expected = String(s.appPassword || ENV_APP_PASSWORD);
  if (String(password || '') === expected) {
    res.setHeader('Set-Cookie', `rm_auth=${getAppAuthToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
    return res.json({ ok: true });
  }
  res.status(401).json({ error: 'パスワードが正しくありません' });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', [
    'rm_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    'rm_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
  ]);
  res.json({ ok: true });
});

app.post('/api/admin/login', requireAuth, (req, res) => {
  const { password } = req.body || {};
  const currentPw = String(getAppSettings().adminPassword || ENV_ADMIN_PASSWORD);
  if (String(password || '') === currentPw) {
    res.setHeader('Set-Cookie', `rm_admin=${getAdminToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`);
    return res.json({ ok: true });
  }
  res.status(401).json({ error: '管理パスワードが正しくありません' });
});

app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', 'rm_admin=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// --- 設定・システム情報 API ---
app.get('/api/settings', requireAuth, (req, res) => {
  res.json(getPublicSettings());
});

function getStorageStats() {
  const usedPaths = new Set(
    db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path))
  );
  const uploadFiles = fs.readdirSync(UPLOAD_DIR);
  let totalUploadBytes = 0;
  let unusedCount = 0;
  let unusedBytes = 0;

  for (const f of uploadFiles) {
    const stat = fs.statSync(path.join(UPLOAD_DIR, f));
    totalUploadBytes += stat.size;
    if (!usedPaths.has(f)) {
      unusedCount++;
      unusedBytes += stat.size;
    }
  }

  const dbSizeKB = fs.existsSync(DB_PATH) ? Math.round(fs.statSync(DB_PATH).size / 1024) : 0;
  const receiptCount = db.prepare('SELECT COUNT(*) AS c FROM receipts').get().c;
  const itemCount = db.prepare('SELECT COUNT(*) AS c FROM items').get().c;
  const stores = db.prepare('SELECT store, COUNT(*) AS count FROM receipts GROUP BY store ORDER BY count DESC').all();
  const itemNames = db.prepare('SELECT name, COUNT(*) AS count FROM items GROUP BY name ORDER BY count DESC').all();

  return {
    dbSizeKB,
    receiptCount,
    itemCount,
    uploadCount: uploadFiles.length,
    uploadSizeMB: (totalUploadBytes / (1024 * 1024)).toFixed(2),
    unusedCount,
    unusedSizeMB: (unusedBytes / (1024 * 1024)).toFixed(2),
    stores,
    itemNames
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
    ...getPublicSettings(),
    requireAppAuth: Boolean(s.requireAppAuth),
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
  if (Array.isArray(body.categories) && body.categories.length > 0) updates.categories = body.categories;
  if (Array.isArray(body.paymentMethods) && body.paymentMethods.length > 0) updates.paymentMethods = body.paymentMethods;
  if (Array.isArray(body.storages) && body.storages.length > 0) updates.storages = body.storages;
  if (typeof body.defaultPayment === 'string') updates.defaultPayment = body.defaultPayment;
  if (body.defaultTaxType === '内税' || body.defaultTaxType === '外税') updates.defaultTaxType = body.defaultTaxType;
  if (body.expiryWarnDays !== undefined) updates.expiryWarnDays = Math.max(0, Number(body.expiryWarnDays) || 3);
  if (body.monthlyBudget !== undefined) updates.monthlyBudget = Math.max(0, Math.round(Number(body.monthlyBudget) || 0));
  if (body.ocrEngine === 'transformers' || body.ocrEngine === 'tesseract') updates.ocrEngine = body.ocrEngine;
  if (body.ocrMaxSide !== undefined) updates.ocrMaxSide = Math.min(2400, Math.max(480, Number(body.ocrMaxSide) || 1260));
  if (typeof body.ocrAutoRun === 'boolean') updates.ocrAutoRun = body.ocrAutoRun;
  if (typeof body.discordWebhook === 'string') updates.discordWebhook = body.discordWebhook.trim();
  if (body.notifyDays !== undefined) updates.notifyDays = Math.max(0, Number(body.notifyDays) || 3);
  if (typeof body.notifyShopping === 'boolean') updates.notifyShopping = body.notifyShopping;

  const cookiesToSet = [];
  if (typeof body.newAppPassword === 'string' && body.newAppPassword.trim().length > 0) {
    updates.appPassword = body.newAppPassword.trim();
  }
  if (typeof body.newAdminPassword === 'string' && body.newAdminPassword.trim().length > 0) {
    updates.adminPassword = body.newAdminPassword.trim();
  }

  saveAppSettings(updates);

  if (updates.appPassword) {
    cookiesToSet.push(`rm_auth=${getAppAuthToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
  }
  if (updates.adminPassword) {
    cookiesToSet.push(`rm_admin=${getAdminToken()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400`);
  }
  if (cookiesToSet.length > 0) {
    res.setHeader('Set-Cookie', cookiesToSet);
  }

  broadcastUpdate('settings');
  res.json({ ok: true });
});

// 店舗名の一括統合
app.post('/api/admin/merge-stores', requireAdmin, (req, res) => {
  const { fromStore, toStore } = req.body || {};
  if (!fromStore || !toStore || fromStore.trim() === toStore.trim()) {
    return res.status(400).json({ error: '統合元と統合先の店舗名を正しく指定してください' });
  }
  const info = db.prepare('UPDATE receipts SET store = ? WHERE store = ?').run(toStore.trim(), fromStore.trim());
  broadcastUpdate('receipts');
  res.json({ ok: true, updated: info.changes });
});

// 商品名の表記ゆれ一括統合
app.post('/api/admin/merge-items', requireAdmin, (req, res) => {
  const { fromName, toName } = req.body || {};
  if (!fromName || !toName || fromName.trim() === toName.trim()) {
    return res.status(400).json({ error: '統合元と統合先の商品名を正しく指定してください' });
  }
  const info = db.prepare('UPDATE items SET name = ? WHERE name = ?').run(toName.trim(), fromName.trim());
  db.prepare('UPDATE shopping_list SET name = ? WHERE name = ?').run(toName.trim(), fromName.trim());
  broadcastUpdate('all');
  res.json({ ok: true, updated: info.changes });
});

// 未使用画像の一括削除
app.post('/api/admin/cleanup-images', requireAdmin, (req, res) => {
  const usedPaths = new Set(
    db.prepare("SELECT DISTINCT image_path FROM receipts WHERE image_path != ''").all().map((r) => path.basename(r.image_path))
  );
  const uploadFiles = fs.readdirSync(UPLOAD_DIR);
  let deleted = 0;
  for (const f of uploadFiles) {
    if (!usedPaths.has(f)) {
      fs.unlinkSync(path.join(UPLOAD_DIR, f));
      deleted++;
    }
  }
  res.json({ ok: true, deleted });
});

// --- SSE ---
app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

  sseClients.add(res);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
});

// --- DB ヘルパー ---
function toNullableInt(val) {
  if (val === '' || val === null || val === undefined || isNaN(Number(val))) return null;
  return Math.round(Number(val));
}

function getAllReceipts() {
  const receiptRows = db.prepare('SELECT * FROM receipts ORDER BY date DESC, created_at DESC').all();
  const itemRows = db.prepare('SELECT * FROM items').all();
  const byReceipt = new Map();

  for (const row of itemRows) {
    if (!byReceipt.has(row.receipt_id)) byReceipt.set(row.receipt_id, []);
    byReceipt.get(row.receipt_id).push({
      id: row.id,
      name: row.name,
      unitPrice: row.unit_price,
      qty: row.qty,
      taxMode: row.tax_mode,
      discountVal: row.discount_val,
      discountType: row.discount_type,
      category: row.category,
      storage: row.storage,
      expiryDate: row.expiry_date,
      status: row.status
    });
  }

  return receiptRows.map((r) => ({
    id: r.id,
    date: r.date,
    store: r.store,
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
    items: byReceipt.get(r.id) || []
  }));
}

const insertReceiptTx = db.transaction((receipt) => {
  db.prepare(`
    INSERT INTO receipts (
      id, date, store, payment_method, overall_discount, overall_discount_reason,
      tax_type, tax8_base, tax8_amount, tax10_base, tax10_amount,
      manual_total, memo, image_path
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    receipt.id,
    receipt.date,
    receipt.store,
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
    receipt.imagePath || ''
  );

  const stmtItem = db.prepare(`
    INSERT INTO items (id, receipt_id, name, unit_price, qty, tax_mode, discount_val, discount_type, category, storage, expiry_date, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const it of receipt.items || []) {
    const itemId = it.id || `i_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    stmtItem.run(
      itemId,
      receipt.id,
      it.name || '',
      Number(it.unitPrice) || 0,
      Math.max(1, Number(it.qty) || 1),
      it.taxMode || 'inc',
      Number(it.discountVal) || 0,
      it.discountType || 'yen',
      it.category || 'その他',
      it.storage || '冷蔵',
      it.expiryDate || '',
      it.status || 'active'
    );
  }
});

const updateReceiptTx = db.transaction((id, receipt) => {
  db.prepare(`
    UPDATE receipts SET
      date = ?, store = ?, payment_method = ?, overall_discount = ?, overall_discount_reason = ?,
      tax_type = ?, tax8_base = ?, tax8_amount = ?, tax10_base = ?, tax10_amount = ?,
      manual_total = ?, memo = ?, image_path = ?
    WHERE id = ?
  `).run(
    receipt.date,
    receipt.store,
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
    id
  );

  db.prepare('DELETE FROM items WHERE receipt_id = ?').run(id);

  const stmtItem = db.prepare(`
    INSERT INTO items (id, receipt_id, name, unit_price, qty, tax_mode, discount_val, discount_type, category, storage, expiry_date, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const it of receipt.items || []) {
    const itemId = it.id || `i_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    stmtItem.run(
      itemId,
      id,
      it.name || '',
      Number(it.unitPrice) || 0,
      Math.max(1, Number(it.qty) || 1),
      it.taxMode || 'inc',
      Number(it.discountVal) || 0,
      it.discountType || 'yen',
      it.category || 'その他',
      it.storage || '冷蔵',
      it.expiryDate || '',
      it.status || 'active'
    );
  }
});

function deleteImageFileIfUnused(imagePath) {
  if (!imagePath || !imagePath.startsWith('/uploads/')) return;
  const count = db.prepare('SELECT COUNT(*) AS c FROM receipts WHERE image_path = ?').get(imagePath).c;
  if (count > 0) return;
  const full = path.join(UPLOAD_DIR, path.basename(imagePath));
  if (fs.existsSync(full)) fs.unlink(full, () => {});
}

// --- 画像アップロード & OCR & レシピ提案 API ---
app.post('/api/upload', requireAuth, upload.single('image'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ファイルがありません' });
  res.json({ imagePath: `/uploads/${req.file.filename}` });
});

app.post('/api/ocr', requireAuth, async (req, res) => {
  try {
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
    const targetEngine = engine === 'auto' ? s.ocrEngine : engine;
    const result = await recognizeReceipt(fullPath, targetEngine, {
      maxSide: Number(s.ocrMaxSide) || 1260,
      categories: s.categories,
      paymentMethods: s.paymentMethods
    });
    res.json(result);
  } catch (err) {
    console.error('[OCR Error]', err);
    res.status(500).json({ error: err.message || 'OCR解析に失敗しました' });
  }
});

app.post('/api/recipe-suggest', requireAuth, async (req, res) => {
  try {
    const { ingredients } = req.body || {};
    const result = await suggestRecipes(ingredients);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'レシピ提案に失敗しました' });
  }
});

// --- レシート API ---
app.get('/api/receipts', requireAuth, (req, res) => {
  res.json(getAllReceipts());
});

app.post('/api/receipts', requireAuth, (req, res) => {
  const receipt = req.body;
  if (!receipt || !receipt.store || !Array.isArray(receipt.items)) {
    return res.status(400).json({ error: '入力データが不正です' });
  }
  receipt.id = receipt.id || `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  insertReceiptTx(receipt);
  broadcastUpdate('receipts');
  res.status(201).json(receipt);
});

app.put('/api/receipts/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT image_path FROM receipts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'レシートが見つかりません' });

  updateReceiptTx(id, req.body);
  if (existing.image_path && existing.image_path !== req.body.imagePath) {
    deleteImageFileIfUnused(existing.image_path);
  }
  broadcastUpdate('receipts');
  res.json({ ok: true });
});

app.delete('/api/receipts/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const existing = db.prepare('SELECT image_path FROM receipts WHERE id = ?').get(id);
  db.prepare('DELETE FROM receipts WHERE id = ?').run(id);
  if (existing?.image_path) deleteImageFileIfUnused(existing.image_path);
  broadcastUpdate('receipts');
  res.json({ ok: true });
});

app.patch('/api/receipts/:receiptId/items/:itemId', requireAuth, (req, res) => {
  const { receiptId, itemId } = req.params;
  const { status } = req.body;
  if (!['active', 'consumed', 'wasted'].includes(status)) {
    return res.status(400).json({ error: '不正なステータスです' });
  }
  const info = db.prepare('UPDATE items SET status = ? WHERE id = ? AND receipt_id = ?').run(status, itemId, receiptId);
  if (info.changes === 0) return res.status(404).json({ error: '商品が見つかりません' });
  broadcastUpdate('receipts');
  res.json({ ok: true });
});

app.post('/api/import', requireAdmin, (req, res) => {
  const { mode, data } = req.body;
  if (!Array.isArray(data)) return res.status(400).json({ error: 'JSONは配列形式である必要があります' });

  const runImport = db.transaction(() => {
    if (mode === 'overwrite') db.prepare('DELETE FROM receipts').run();
    for (const r of data) {
      const id = r.id || `r_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const exists = db.prepare('SELECT id FROM receipts WHERE id = ?').get(id);
      if (exists) updateReceiptTx(id, { ...r, id });
      else insertReceiptTx({ ...r, id });
    }
  });
  runImport();
  broadcastUpdate('receipts');
  res.json({ ok: true });
});

app.delete('/api/receipts', requireAdmin, (req, res) => {
  db.prepare('DELETE FROM receipts').run();
  broadcastUpdate('receipts');
  res.json({ ok: true });
});

// --- 買い物リスト API & Discord通知 ---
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
  const rows = db.prepare('SELECT * FROM shopping_list ORDER BY checked ASC, created_at DESC').all();
  res.json(rows.map((r) => ({ ...r, checked: Boolean(r.checked) })));
});

app.post('/api/shopping', requireAuth, async (req, res) => {
  const { name, category = 'その他', storage = '冷蔵', qty = 1 } = req.body || {};
  if (!name || !name.trim()) return res.status(400).json({ error: '商品名を入力してください' });
  const id = `s_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const cleanName = name.trim();
  const numQty = Math.max(1, Number(qty) || 1);

  db.prepare('INSERT INTO shopping_list (id, name, category, storage, qty, checked) VALUES (?, ?, ?, ?, ?, 0)')
    .run(id, cleanName, category, storage, numQty);
  broadcastUpdate('shopping');

  if (getAppSettings().notifyShopping) {
    notifyDiscordMessage(`🛒 **買い物リストに追加**: ${cleanName} ×${numQty}（${category}）`);
  }
  res.status(201).json({ id });
});

app.patch('/api/shopping/:id', requireAuth, (req, res) => {
  const { id } = req.params;
  const { checked, qty } = req.body || {};
  if (typeof checked === 'boolean') db.prepare('UPDATE shopping_list SET checked = ? WHERE id = ?').run(checked ? 1 : 0, id);
  if (qty !== undefined) db.prepare('UPDATE shopping_list SET qty = ? WHERE id = ?').run(Math.max(1, Number(qty) || 1), id);
  broadcastUpdate('shopping');
  res.json({ ok: true });
});

app.delete('/api/shopping/:id', requireAuth, (req, res) => {
  db.prepare('DELETE FROM shopping_list WHERE id = ?').run(req.params.id);
  broadcastUpdate('shopping');
  res.json({ ok: true });
});

app.delete('/api/shopping', requireAuth, (req, res) => {
  if (req.query.onlyChecked === '1') {
    const checkedItems = db.prepare('SELECT name, qty FROM shopping_list WHERE checked = 1').all();
    db.prepare('DELETE FROM shopping_list WHERE checked = 1').run();
    if (getAppSettings().notifyShopping && checkedItems.length > 0) {
      const listStr = checkedItems.map((i) => `${i.name}×${i.qty}`).join('、');
      notifyDiscordMessage(`✅ **買い物完了・リスト消化**: ${listStr}`);
    }
  } else {
    db.prepare('DELETE FROM shopping_list').run();
  }
  broadcastUpdate('shopping');
  res.json({ ok: true });
});

// --- バックアップ＆Discord通知 ---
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
  res.download(fullPath, safeName);
});

function getTodayJST() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

async function sendExpiryNotification(isTest = false) {
  const s = getAppSettings();
  const webhookUrl = (s.discordWebhook || '').trim();
  const notifyDays = Number(s.notifyDays ?? 3);

  if (!webhookUrl) {
    if (isTest) throw new Error('Discord Webhook URL が設定されていません');
    return;
  }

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

  const resp = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content })
  });
  if (!resp.ok) throw new Error(`Webhook送信失敗: HTTP ${resp.status}`);
}

app.post('/api/admin/notify-test', requireAdmin, async (req, res) => {
  try {
    await sendExpiryNotification(true);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

if (cron.validate(BACKUP_CRON)) {
  cron.schedule(BACKUP_CRON, () => runBackup().catch(console.error));
}
if (cron.validate(NOTIFY_CRON)) {
  cron.schedule(NOTIFY_CRON, () => sendExpiryNotification(false).catch(console.error));
}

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
  console.log('レシート＆賞味期限管理サーバー (SQLite版) 起動');
  console.log(`ローカルアクセス     : http://localhost:${PORT}`);
  getLanAddresses().forEach((ip) => console.log(`他端末アクセス       : http://${ip}:${PORT}`));
  console.log(`Webログイン認証      : ${s.requireAppAuth ? `有効 (パスワード: ${s.appPassword})` : '無効'}`);
  console.log(`管理画面パスワード   : ${s.adminPassword}`);
  console.log('==========================================');
});