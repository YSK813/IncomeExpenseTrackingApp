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

// recognizeReceipt と runTransformersInference のシグネチャのみ以下のように更新
async function runTransformersInference(filePath, options = {}) {
  const { RawImage } = await import('@huggingface/transformers');
  const { processor, model, modelId } = await getTransformersEngine();

  const activeCategories = Array.isArray(options.categories) && options.categories.length > 0 ? options.categories : CATEGORIES;
  const activePayments = Array.isArray(options.paymentMethods) && options.paymentMethods.length > 0 ? options.paymentMethods : PAYMENT_METHODS;

  let image = await RawImage.read(filePath);
  const maxSide = Number(options.maxSide || process.env.OCR_MAX_IMAGE_SIDE || 1260);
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
  "paymentMethod": "${activePayments.join(' / ')} のいずれか1つ",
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
      "category": "${activeCategories.join(' / ')} のいずれか1つ",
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
  return normalizeParsedData(parsed, `transformers.js (${modelId})`, rawOutput, activeCategories, activePayments);
}

// normalizeParsedData もカスタムマスタを受け取れるように拡張
function normalizeParsedData(parsed, engineName, rawText = '', activeCategories = CATEGORIES, activePayments = PAYMENT_METHODS) {
  const numOrNull = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Math.round(Number(v)));

  return {
    engine: engineName,
    date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : '',
    store: (parsed.store || '').trim(),
    paymentMethod: activePayments.includes(parsed.paymentMethod) ? parsed.paymentMethod : (activePayments[0] || '現金'),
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
      category: activeCategories.includes(it.category) ? it.category : (activeCategories[activeCategories.length - 1] || 'その他'),
      storage: STORAGES.includes(it.storage) ? it.storage : '冷蔵'
    })).filter((it) => it.name),
    rawText
  };
}

function parseWithTransformersJS(filePath, options = {}) {
  const task = () => runTransformersInference(filePath, options);
  inferenceQueue = inferenceQueue.then(task, task);
  return inferenceQueue;
}

async function recognizeReceipt(filePath, preferredEngine = 'auto', options = {}) {
  if (preferredEngine === 'tesseract') {
    return parseWithTesseract(filePath);
  }
  return parseWithTransformersJS(filePath, options);
}

// --- 期限間近食材からの使い切りレシピ提案 ---
async function suggestRecipes(ingredients = []) {
  const cleanList = ingredients.map((s) => String(s || '').trim()).filter(Boolean);
  if (cleanList.length === 0) {
    throw new Error('食材を1つ以上選択してください');
  }

  // すでにメモリにVLMがロード済みなら活用（未ロード時は待ち時間を避けて高速ルール提案を使用）
  if (tfModel && tfProcessor) {
    try {
      const prompt = `次の食材を優先的に使い切る家庭料理のレシピを3つ提案してください。
食材: ${cleanList.join('、')}
出力形式（簡潔に箇条書き）:
1. 【料理名】簡単な手順と味付けのポイント（所要時間）`;

      const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
      const chatText = tfProcessor.apply_chat_template(messages, { add_generation_prompt: true });
      const inputs = await tfProcessor(chatText);
      const generatedIds = await tfModel.generate({ ...inputs, max_new_tokens: 512, do_sample: false });
      const promptLen = inputs.input_ids.dims.at(-1);
      const trimmedIds = generatedIds.slice(null, [promptLen, null]);
      const output = tfProcessor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';
      if (output.trim()) {
        return { source: 'ローカルAI (Qwen2.5-VL)', text: output.trim() };
      }
    } catch (e) {
      console.warn('[Recipe AI Fallback]', e.message);
    }
  }

  // 高速アレンジ提案（フォールバック）
  const joined = cleanList.join('・');
  const text = [
    `1. 【${joined}の具だくさん炒め】\n   ごま油またはサラダ油で火の通りにくい順に炒め、鶏ガラスープの素・醤油・塩こしょうで調味（約10分）`,
    `2. 【${joined}のほっこり味噌汁 / コンソメスープ】\n   食べやすい大きさに切って出汁で煮るだけで、複数の余り食材を一度に消費可能（約12分）`,
    `3. 【${joined}のチーズ焼き / 卵とじ丼】\n   めんつゆでさっと煮て溶き卵でとじるか、耐熱皿に入れてチーズをのせてトースターで焼く（約15分）`
  ].join('\n\n');

  return { source: 'クイック献立提案', text };
}

module.exports = { recognizeReceipt, suggestRecipes };

module.exports = { recognizeReceipt };