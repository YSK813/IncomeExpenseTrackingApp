const fs = require('fs');
const path = require('path');
const { createWorker } = require('tesseract.js');

const CATEGORIES = [
  '生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍',
  '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', 'その他'
];
const STORAGES = ['冷蔵', '冷凍', '常温'];
const PAYMENT_METHODS = [
  '現金', 'クレジットカード', 'PayPay・QR決済', '電子マネー・交通系IC', 'デビットカード', 'ポイント・商品券', 'その他'
];

let tfProcessor = null;
let tfModel = null;
let tfLoadedKey = null;
let inferenceQueue = Promise.resolve();

async function getTransformersEngine() {
  const modelId = (process.env.LOCAL_ONNX_MODEL || 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX').trim();
  const device = (process.env.LOCAL_ONNX_DEVICE || 'cpu').trim();
  const cacheKey = `${modelId}::${device}`;

  if (tfModel && tfProcessor && tfLoadedKey === cacheKey) {
    return { processor: tfProcessor, model: tfModel, modelId };
  }

  console.log(`[OCR] ローカルモデルをメモリにロード中... (${modelId} / device=${device})`);
  const { AutoProcessor, AutoModelForImageTextToText, env } = await import('@huggingface/transformers');
  env.cacheDir = path.join(__dirname, 'models');

  tfProcessor = await AutoProcessor.from_pretrained(modelId);
  tfModel = await AutoModelForImageTextToText.from_pretrained(modelId, {
    device,
    dtype: {
      embed_tokens: 'q4',
      vision_encoder: 'q4',
      decoder_model_merged: 'q4'
    }
  });
  tfLoadedKey = cacheKey;
  console.log('[OCR] ローカルモデルのロード完了');

  return { processor: tfProcessor, model: tfModel, modelId };
}

function normalizeParsedData(parsed, engineName, rawText = '') {
  const numOrNull = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Math.round(Number(v)));

  return {
    engine: engineName,
    date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : '',
    store: (parsed.store || '').trim(),
    paymentMethod: PAYMENT_METHODS.includes(parsed.paymentMethod) ? parsed.paymentMethod : '現金',
    overallDiscount: Math.max(0, Math.round(Number(parsed.overallDiscount) || 0)),
    overallDiscountReason: (parsed.overallDiscountReason || '').trim(),
    taxType: parsed.taxType === '外税' ? '外税' : '内税',
    tax8Base: numOrNull(parsed.tax8Base),
    tax8Amount: numOrNull(parsed.tax8Amount),
    tax10Base: numOrNull(parsed.tax10Base),
    tax10Amount: numOrNull(parsed.tax10Amount),
    total: numOrNull(parsed.total),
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
    rawText
  };
}

async function runTransformersInference(filePath) {
  const { RawImage } = await import('@huggingface/transformers');
  const { processor, model, modelId } = await getTransformersEngine();

  let image = await RawImage.read(filePath);
  const maxSide = Number(process.env.OCR_MAX_IMAGE_SIDE || 1260);
  let targetW = image.width;
  let targetH = image.height;

  if (targetW > maxSide || targetH > maxSide) {
    const scale = maxSide / Math.max(targetW, targetH);
    targetW *= scale;
    targetH *= scale;
  }

  const alignedW = Math.max(28, Math.round(targetW / 28) * 28);
  const alignedH = Math.max(28, Math.round(targetH / 28) * 28);
  if (image.width !== alignedW || image.height !== alignedH) {
    image = await image.resize(alignedW, alignedH);
  }

  const prompt = `この日本のレシート画像を読み取り、以下のJSON形式のみを出力してください（説明文や前置きは不要）。
{
  "date": "YYYY-MM-DD（不明なら空文字）",
  "store": "店舗名",
  "paymentMethod": "${PAYMENT_METHODS.join(' / ')} のいずれか1つ",
  "overallDiscount": レシート全体から引かれている割引・クーポン・ポイント値引きの合計金額（整数、なければ0）,
  "overallDiscountReason": "全体割引の理由（例: クーポン値引、5%OFFデー、ポイント利用など。記載がなければ空文字）",
  "taxType": "内税" または "外税",
  "tax8Base": 8%対象額の整数またはnull,
  "tax8Amount": 8%消費税額の整数またはnull,
  "tax10Base": 10%対象額の整数またはnull,
  "tax10Amount": 10%消費税額の整数またはnull,
  "total": 最終合計金額の整数またはnull,
  "items": [
    {
      "name": "商品名",
      "unitPrice": 単価の整数,
      "qty": 数量の整数,
      "taxMode": "inc" または "ex8" または "ex10",
      "discountVal": 個別商品の値引き額（整数、なければ0）,
      "discountType": "yen" または "percent",
      "category": "${CATEGORIES.join(' / ')} のいずれか1つ",
      "storage": "冷蔵" または "冷凍" または "常温"
    }
  ]
}
ルール:
- 小計・合計・消費税・お預り・お釣り行は items から除外する。
- 個別商品の直下にある値引きは、その商品の discountVal に含める。
- レシート全体の小計後に引かれている割引（全体割引・クーポン・会員割引等）は overallDiscount と overallDiscountReason に記載する。
- レシート下部の「8%対象」「内消費税8%」「外税8%」「10%対象」などを読み取り、taxType・tax8Base・tax8Amount・tax10Base・tax10Amount に反映する。`;

  const messages = [
    {
      role: 'user',
      content: [
        { type: 'image' },
        { type: 'text', text: prompt }
      ]
    }
  ];

  const chatText = processor.apply_chat_template(messages, { add_generation_prompt: true });
  const inputs = await processor(chatText, [image]);

  const generatedIds = await model.generate({
    ...inputs,
    max_new_tokens: 1280,
    do_sample: false
  });

  const promptLen = inputs.input_ids.dims.at(-1);
  const trimmedIds = generatedIds.slice(null, [promptLen, null]);
  const rawOutput = processor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';

  const match = rawOutput.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('モデル出力からJSONを抽出できませんでした');
  }
  const parsed = JSON.parse(match[0]);
  return normalizeParsedData(parsed, `transformers.js (${modelId})`, rawOutput);
}

function parseWithTransformersJS(filePath) {
  const task = () => runTransformersInference(filePath);
  inferenceQueue = inferenceQueue.then(task, task);
  return inferenceQueue;
}

// --- フォールバック用 Tesseract.js ---
let tesseractWorker = null;

async function parseWithTesseract(filePath) {
  if (!tesseractWorker) {
    const cachePath = path.join(__dirname, 'tessdata');
    fs.mkdirSync(cachePath, { recursive: true });
    tesseractWorker = await createWorker(['eng', 'jpn'], 1, { cachePath });
  }
  const { data } = await tesseractWorker.recognize(filePath);
  const rawText = data.text || '';
  const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean);

  let date = '';
  for (const line of lines) {
    const m = line.match(/(20\d{2})\s*[\/\-年.]\s*(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})/);
    if (m) {
      date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      break;
    }
  }

  let store = '';
  for (const line of lines.slice(0, 6)) {
    if (/^(TEL|電話|領収|レシート|登録番号|T\d{13}|20\d{2})/i.test(line)) continue;
    if (/^[\d\-\s:\/¥\\]+$/.test(line)) continue;
    if (line.length >= 2) { store = line; break; }
  }

  // 支払方法の簡易検出
  let paymentMethod = '現金';
  if (/PayPay|楽天ペイ|d払い|au\s*PAY|メルペイ|バーコード/i.test(rawText)) paymentMethod = 'PayPay・QR決済';
  else if (/クレジット|VISA|Master|JCB|AMEX|一括/i.test(rawText)) paymentMethod = 'クレジットカード';
  else if (/Suica|PASMO|ICOCA|iD|QUICPay|WAON|nanaco|楽天Edy/i.test(rawText)) paymentMethod = '電子マネー・交通系IC';

  // 内税 / 外税の簡易検出
  const taxType = /外税|税別/.test(rawText) && !/内税/.test(rawText) ? '外税' : '内税';

  // 8% / 10% 対象額・税額の簡易検出
  let tax8Base = null, tax8Amount = null, tax10Base = null, tax10Amount = null;
  let overallDiscount = 0;
  let overallDiscountReason = '';
  let total = null;
  const items = [];

  for (const line of lines) {
    // 8%対象・税額
    const m8 = line.match(/8%\s*(?:対象|課税)[^\d]*([0-9,]+)/);
    if (m8) tax8Base = Number(m8[1].replace(/,/g, ''));
    const t8 = line.match(/(?:内|外)?(?:消費税|税)[^\d]*8%[^\d]*([0-9,]+)/) || line.match(/8%[^\d]*(?:内|外)?(?:消費税|税)[^\d]*([0-9,]+)/);
    if (t8) tax8Amount = Number(t8[1].replace(/,/g, ''));

    // 10%対象・税額
    const m10 = line.match(/10%\s*(?:対象|課税)[^\d]*([0-9,]+)/);
    if (m10) tax10Base = Number(m10[1].replace(/,/g, ''));
    const t10 = line.match(/(?:内|外)?(?:消費税|税)[^\d]*10%[^\d]*([0-9,]+)/) || line.match(/10%[^\d]*(?:内|外)?(?:消費税|税)[^\d]*([0-9,]+)/);
    if (t10) tax10Amount = Number(t10[1].replace(/,/g, ''));

    // 全体割引・クーポン検出
    if (/(クーポン|全体割引|合計割引|会員割引|特別割引|ポイント利用)/.test(line)) {
      const dm = line.match(/[-−▲]?\s*[¥\\￥]?\s*([0-9,]{1,6})\s*円?/);
      if (dm) {
        overallDiscount += Number(dm[1].replace(/,/g, ''));
        const reasonPart = line.replace(/[-−▲¥\\￥0-9,円\s]+/g, ' ').trim();
        if (reasonPart) overallDiscountReason = overallDiscountReason ? `${overallDiscountReason} / ${reasonPart}` : reasonPart;
      }
      continue;
    }

    if (/合計/.test(line) && !/小計/.test(line)) {
      const tm = line.match(/[¥\\￥]?\s*([0-9,]{2,7})\s*円?/);
      if (tm) total = Number(tm[1].replace(/,/g, ''));
      continue;
    }

    if (/(小計|合計|お買上|お預り|お釣|消費税|内税|外税|対象|ポイント)/.test(line)) continue;
    const m = line.match(/^(.+?)\s+[¥\\￥]?\s*([0-9,]{2,6})\s*(円|[*※軽外内])?$/);
    if (!m) continue;
    const name = m[1].replace(/^[*※軽\s]+/, '').trim();
    const price = Number(m[2].replace(/,/g, ''));
    if (name && price > 0 && price <= 200000 && !/^\d+$/.test(name)) {
      items.push({
        name,
        unitPrice: price,
        qty: 1,
        taxMode: /[*※軽]/.test(m[3] || '') ? 'ex8' : 'inc',
        discountVal: 0,
        discountType: 'yen',
        category: 'その他',
        storage: '冷蔵'
      });
    }
  }

  return normalizeParsedData(
    { date, store, paymentMethod, overallDiscount, overallDiscountReason, taxType, tax8Base, tax8Amount, tax10Base, tax10Amount, total, items },
    'tesseract (fallback)',
    rawText
  );
}

async function recognizeReceipt(filePath, preferredEngine = 'auto') {
  if (preferredEngine === 'tesseract') {
    return parseWithTesseract(filePath);
  }
  return parseWithTransformersJS(filePath);
}

module.exports = { recognizeReceipt };