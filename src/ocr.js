const fs = require('fs');
const path = require('path');
const { createWorker } = require('tesseract.js');

const CATEGORIES = [
  '生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍',
  '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', 'その他'
];
const STORAGES = ['冷蔵', '冷凍', '常温'];

const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic'
};

// --- Gemini API による高精度構造化OCR ---
async function parseWithGemini(filePath) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY が設定されていません');

  const model = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME_MAP[ext] || 'image/jpeg';
  const base64Data = fs.readFileSync(filePath).toString('base64');

  const prompt = `
この日本のレシート画像を解析し、購入情報をJSONで抽出してください。
ルール:
- date: 購入日を YYYY-MM-DD 形式で抽出（不明なら空文字）
- store: 店舗名（チェーン名＋支店名など）
- total: レシートに記載された最終合計金額（税込、整数。不明ならnull）
- items: 購入商品の配列。合計・小計・お預り・お釣り・消費税行・ポイント行は除外する。
  - 値引き行が直前の商品に紐づく場合は、その商品の discountVal（円）に統合する。
  - 軽減税率対象（* や ※ や 軽 マーク付き）で税抜表記なら taxMode は "ex8"、標準税率で税抜なら "ex10"、内税/税込表記なら "inc"。
  - category は次から最も近いものを1つ選ぶ: ${CATEGORIES.join(', ')}
  - storage は次から選ぶ: ${STORAGES.join(', ')}
`.trim();

  const schema = {
    type: 'OBJECT',
    properties: {
      date: { type: 'STRING' },
      store: { type: 'STRING' },
      total: { type: 'INTEGER', nullable: true },
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            name: { type: 'STRING' },
            unitPrice: { type: 'INTEGER' },
            qty: { type: 'INTEGER' },
            taxMode: { type: 'STRING', enum: ['inc', 'ex8', 'ex10'] },
            discountVal: { type: 'INTEGER' },
            discountType: { type: 'STRING', enum: ['yen', 'percent'] },
            category: { type: 'STRING', enum: CATEGORIES },
            storage: { type: 'STRING', enum: STORAGES }
          },
          required: ['name', 'unitPrice', 'qty', 'taxMode', 'discountVal', 'discountType', 'category', 'storage']
        }
      }
    },
    required: ['date', 'store', 'items']
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { text: prompt },
            { inline_data: { mime_type: mimeType, data: base64Data } }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: schema,
        temperature: 0.1
      }
    })
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini APIエラー (HTTP ${resp.status}): ${errText.slice(0, 200)}`);
  }

  const json = await resp.json();
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Gemini APIから有効な結果が返りませんでした');

  const parsed = JSON.parse(text);
  return {
    engine: `gemini (${model})`,
    date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : '',
    store: (parsed.store || '').trim(),
    total: typeof parsed.total === 'number' ? parsed.total : null,
    items: (parsed.items || []).map((it) => ({
      name: String(it.name || '').trim(),
      unitPrice: Math.max(0, Number(it.unitPrice) || 0),
      qty: Math.max(1, Number(it.qty) || 1),
      taxMode: ['inc', 'ex8', 'ex10'].includes(it.taxMode) ? it.taxMode : 'inc',
      discountVal: Math.max(0, Number(it.discountVal) || 0),
      discountType: it.discountType === 'percent' ? 'percent' : 'yen',
      category: CATEGORIES.includes(it.category) ? it.category : 'その他',
      storage: STORAGES.includes(it.storage) ? it.storage : '冷蔵'
    })).filter((it) => it.name),
    rawText: ''
  };
}

// --- Tesseract.js によるローカルOCR（ワーカー再利用＆直列実行） ---
let tesseractWorker = null;
let workerQueue = Promise.resolve();

async function getTesseractWorker() {
  if (!tesseractWorker) {
    tesseractWorker = await createWorker('jpn+eng');
  }
  return tesseractWorker;
}

function parseReceiptTextLocal(rawText) {
  const lines = rawText
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);

  // 1. 日付抽出（2026/12/07, 2026年12月7日 など）
  let date = '';
  for (const line of lines) {
    const m = line.match(/(20\d{2})\s*[\/\-年.]\s*(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})/);
    if (m) {
      date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      break;
    }
  }

  // 2. 店舗名抽出（上部の非数字・非電話番号行を優先）
  let store = '';
  for (const line of lines.slice(0, 6)) {
    if (/^(TEL|電話|領収|レシート|登録番号|T\d{13}|20\d{2})/i.test(line)) continue;
    if (/^[\d\-\s:\/¥\\]+$/.test(line)) continue;
    if (line.length >= 2) {
      store = line.replace(/[【】\[\]]/g, '').trim();
      break;
    }
  }

  // 3. 商品行と合計金額の抽出
  const ignorePattern = /(小計|合計|お買上|お預り|お釣|釣銭|消費税|内税|外税|対象額|クレジット|PayPay|現金|ポイント|レジ|担当|領収|会員|点数)/i;
  let total = null;
  const items = [];

  for (const line of lines) {
    // 合計行の検出
    if (/合計/.test(line) && !/小計/.test(line)) {
      const tm = line.match(/[¥\\￥]?\s*([0-9,]{2,7})\s*円?/);
      if (tm) total = Number(tm[1].replace(/,/g, ''));
      continue;
    }
    if (ignorePattern.test(line)) continue;

    // 末尾に金額がある行を商品候補とする（例: "牛乳 1L ¥218※"）
    const m = line.match(/^(.+?)\s+[¥\\￥]?\s*([0-9,]{2,6})\s*(円|[*※軽外内])?$/);
    if (!m) continue;

    let name = m[1].replace(/^[*※軽\s]+/, '').trim();
    const price = Number(m[2].replace(/,/g, ''));
    const mark = m[3] || '';

    if (name.length < 1 || price <= 0 || price > 200000) continue;
    if (/^\d+$/.test(name)) continue;

    // 数量表記の簡易検出（例: "2個" "x2"）
    let qty = 1;
    const qm = name.match(/[x×\*]\s*(\d+)$/i);
    if (qm) {
      qty = Math.max(1, Number(qm[1]));
      name = name.slice(0, qm.index).trim();
    }

    items.push({
      name,
      unitPrice: qty > 1 ? Math.round(price / qty) : price,
      qty,
      taxMode: /[*※軽]/.test(mark) ? 'ex8' : 'inc',
      discountVal: 0,
      discountType: 'yen',
      category: 'その他',
      storage: '冷蔵'
    });
  }

  return { engine: 'tesseract (local)', date, store, total, items, rawText };
}

async function parseWithTesseract(filePath) {
  const run = async () => {
    const worker = await getTesseractWorker();
    const { data } = await worker.recognize(filePath);
    return parseReceiptTextLocal(data.text || '');
  };
  workerQueue = workerQueue.then(run, run);
  return workerQueue;
}

// --- メイン関数 ---
async function recognizeReceipt(filePath, preferredEngine = 'auto') {
  const hasGemini = Boolean((process.env.GEMINI_API_KEY || '').trim());

  if (preferredEngine === 'gemini') {
    return parseWithGemini(filePath);
  }
  if (preferredEngine === 'local') {
    return parseWithTesseract(filePath);
  }
  // auto: Geminiキーがあれば優先、なければローカルOCR
  return hasGemini ? parseWithGemini(filePath) : parseWithTesseract(filePath);
}

module.exports = { recognizeReceipt };