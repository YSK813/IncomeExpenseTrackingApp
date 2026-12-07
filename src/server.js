const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'receipts.json');

app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// データファイルの初期化と読み込み
async function readReceipts() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(DATA_FILE, 'utf-8');
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (err.code === 'ENOENT') {
      await fs.writeFile(DATA_FILE, '[]', 'utf-8');
      return [];
    }
    throw err;
  }
}

// データファイルへの書き込み（一時ファイル経由で破損を防止）
async function writeReceipts(receipts) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tempFile = `${DATA_FILE}.tmp`;
  await fs.writeFile(tempFile, JSON.stringify(receipts, null, 2), 'utf-8');
  await fs.rename(tempFile, DATA_FILE);
}

// --- API エンドポイント ---

// 全レシート取得
app.get('/api/receipts', async (req, res) => {
  try {
    const receipts = await readReceipts();
    res.json(receipts);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'データの読み込みに失敗しました' });
  }
});

// レシート新規登録
app.post('/api/receipts', async (req, res) => {
  try {
    const receipt = req.body;
    if (!receipt || !receipt.store || !Array.isArray(receipt.items)) {
      return res.status(400).json({ error: '入力データが不正です' });
    }
    const receipts = await readReceipts();
    receipt.id = receipt.id || `r_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    receipts.unshift(receipt);
    await writeReceipts(receipts);
    res.status(201).json(receipt);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '保存に失敗しました' });
  }
});

// レシート更新
app.put('/api/receipts/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const updated = req.body;
    const receipts = await readReceipts();
    const idx = receipts.findIndex((r) => r.id === id);
    if (idx === -1) {
      return res.status(404).json({ error: '対象レシートが見つかりません' });
    }
    receipts[idx] = { ...updated, id };
    await writeReceipts(receipts);
    res.json(receipts[idx]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '更新に失敗しました' });
  }
});

// レシート削除
app.delete('/api/receipts/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const receipts = await readReceipts();
    const filtered = receipts.filter((r) => r.id !== id);
    await writeReceipts(filtered);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '削除に失敗しました' });
  }
});

// 商品ステータス変更（active / consumed / wasted）
app.patch('/api/receipts/:receiptId/items/:itemId', async (req, res) => {
  try {
    const { receiptId, itemId } = req.params;
    const { status } = req.body;
    if (!['active', 'consumed', 'wasted'].includes(status)) {
      return res.status(400).json({ error: '不正なステータスです' });
    }
    const receipts = await readReceipts();
    const receipt = receipts.find((r) => r.id === receiptId);
    if (!receipt) return res.status(404).json({ error: 'レシートが見つかりません' });

    const item = receipt.items.find((i) => i.id === itemId);
    if (!item) return res.status(404).json({ error: '商品が見つかりません' });

    item.status = status;
    await writeReceipts(receipts);
    res.json(item);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'ステータス更新に失敗しました' });
  }
});

// JSONインポート（上書き or マージ）
app.post('/api/import', async (req, res) => {
  try {
    const { mode, data } = req.body;
    if (!Array.isArray(data)) {
      return res.status(400).json({ error: 'JSONは配列形式である必要があります' });
    }
    let result = [];
    if (mode === 'overwrite') {
      result = data;
    } else {
      const current = await readReceipts();
      const map = new Map(current.map((r) => [r.id, r]));
      for (const r of data) {
        const id = r.id || `r_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        map.set(id, { ...r, id });
      }
      result = Array.from(map.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    }
    await writeReceipts(result);
    res.json({ count: result.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'インポートに失敗しました' });
  }
});

// 全データ削除
app.delete('/api/receipts', async (req, res) => {
  try {
    await writeReceipts([]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: '初期化に失敗しました' });
  }
});

// LAN内のIPアドレス一覧を取得
function getLanAddresses() {
  const nets = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        addresses.push(net.address);
      }
    }
  }
  return addresses;
}

// 0.0.0.0 でバインドして他端末からのアクセスを許可
app.listen(PORT, '0.0.0.0', () => {
  console.log('==========================================');
  console.log('レシート＆賞味期限管理サーバーを起動しました');
  console.log(`ローカルアクセス : http://localhost:${PORT}`);
  const lans = getLanAddresses();
  if (lans.length > 0) {
    lans.forEach((ip) => {
      console.log(`他端末アクセス   : http://${ip}:${PORT}`);
    });
  }
  console.log('==========================================');
});