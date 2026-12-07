const fs = require('fs');
const path = require('path');
const { createWorker } = require('tesseract.js');

const CATEGORIES = [
  '生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍',
  '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', 'その他'
];
const STORAGES = ['冷蔵', '冷凍', '常温'];

// --- Transformers.js（ローカルVLM）キャッシュ＆直列キュー ---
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

async function runTransformersInference(filePath) {
  const { RawImage } = await import('@huggingface/transformers');
  const { processor, model, modelId } = await getTransformersEngine();

  // 1. 長辺制限を適用したうえで、必ず「28の倍数」にリサイズしてテンソルサイズ不一致を防ぐ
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

  // 2. プロンプトと画像からモデル入力を生成
  const prompt = `この日本のレシート画像を読み取り、以下のJSON形式のみを出力してください（説明文や前置きは不要）。
{
  "date": "YYYY-MM-DD（不明なら空文字）",
  "store": "店舗名",
  "total": 合計金額の整数またはnull,
  "items": [
    {
      "name": "商品名",
      "unitPrice": 単価の整数,
      "qty": 数量の整数,
      "taxMode": "inc" または "ex8" または "ex10",
      "discountVal": 値引き額の整数,
      "discountType": "yen" または "percent",
      "category": "${CATEGORIES.join(' / ')} のいずれか1つ",
      "storage": "冷蔵" または "冷凍" または "常温"
    }
  ]
}
ルール:
- 小計・合計・消費税・お預り・お釣り・ポイント行は items から除外する。
- 値引き行が直前の商品に対応する場合は、その商品の discountVal に金額を入れる。
- 軽減税率（* や ※ マーク付きの税抜価格）は taxMode を "ex8" にする。`;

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

  // 3. テキスト生成
  const generatedIds = await model.generate({
    ...inputs,
    max_new_tokens: 1024,
    do_sample: false
  });

  // 4. 入力プロンプト部分を除いてデコード
  const promptLen = inputs.input_ids.dims.at(-1);
  const trimmedIds = generatedIds.slice(null, [promptLen, null]);
  const rawOutput = processor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';

  const match = rawOutput.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('モデル出力からJSONを抽出できませんでした');
  }
  const parsed = JSON.parse(match[0]);

  return {
    engine: `transformers.js (${modelId})`,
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
    rawText: rawOutput
  };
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
    // eng を先頭にした配列で指定することでサブ言語エラーを回避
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

  const items = [];
  for (const line of lines) {
    if (/(小計|合計|お買上|お預り|お釣|消費税|内税|外税|ポイント)/.test(line)) continue;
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

  return { engine: 'tesseract (fallback)', date, store, total: null, items, rawText };
}

// --- エクスポート関数 ---
async function recognizeReceipt(filePath, preferredEngine = 'auto') {
  if (preferredEngine === 'tesseract') {
    return parseWithTesseract(filePath);
  }
  return parseWithTransformersJS(filePath);
}

module.exports = { recognizeReceipt };