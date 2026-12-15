// === ocr.js ===
const fs = require('fs');
const path = require('path');
const { createWorker } = require('tesseract.js');

const CATEGORIES = [
  '生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍',
  '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', '固定費・サブスク', 'その他'
];
const STORAGES = ['冷蔵', '冷凍', '常温'];
const PAYMENT_METHODS = [
  '現金', 'クレジットカード', 'PayPay・QR決済', '電子マネー・交通系IC', 'デビットカード', 'ポイント・商品券', '口座振替', 'その他'
];

// 無料で利用できるオープン重み・オープンソースONNXモデルカタログ（Linux CPU/GPU対応）
const FREE_MODEL_CATALOG = [
  {
    id: 'onnx-community/Qwen3.5-2B-ONNX',
    name: 'Qwen3.5 2B ONNX（おすすめ・バランス型）',
    tier: 'バランス・推奨',
    license: 'Apache 2.0（無料）',
    approxSize: '約1.8〜2.5GB',
    recommendedRam: '4GB以上',
    summary: 'Qwen2.5-VLの後継世代にあたるマルチモーダルモデル。現行より軽量で推論が速く、日本語レシートの品目・金額抽出とJSON出力の安定性に優れます。',
    strengths: ['日本語OCRとJSON構造化が高精度', 'Linux CPUでも比較的軽快に動作', '汎用レシート〜献立生成まで万能']
  },
  {
    id: 'onnx-community/Qwen3-VL-4B-Instruct-ONNX',
    name: 'Qwen3-VL 4B Instruct ONNX（高精度・長文レシート向け）',
    tier: '高精度',
    license: 'Apache 2.0（無料）',
    approxSize: '約3.0〜4.2GB',
    recommendedRam: '8GB以上',
    summary: '細かい印字・傾き・複数税率や割引が混在する長いレシートの認識精度を重視した4Bモデル。献立提案の文章表現もより自然です。',
    strengths: ['細かい文字・長いレシートの読取精度が高い', '複雑なレシート構造の理解に強い', 'メモリ8GB以上・GPU環境と好相性']
  },
  {
    id: 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX',
    name: 'Qwen2.5-VL 3B Instruct ONNX（標準ベースライン）',
    tier: '標準',
    license: 'Apache 2.0（無料）',
    approxSize: '約2.3〜3.2GB',
    recommendedRam: '6GB以上',
    summary: '実績のある3Bマルチモーダルモデル。日本語のレシート読み取りとJSON整形に対応し、標準的なLinux環境で安定した動作を見込めます。',
    strengths: ['実績ある3B構成で安定性が高い', '日本語レシート項目抽出に対応', '標準的なPC・サーバー向け']
  },
  {
    id: 'onnx-community/Qwen3.5-0.8B-ONNX',
    name: 'Qwen3.5 0.8B ONNX（超軽量・高速動作向け）',
    tier: '超軽量・高速',
    license: 'Apache 2.0（無料）',
    approxSize: '約0.7〜1.2GB',
    recommendedRam: '2〜4GB以上',
    summary: '0.8Bパラメータの超軽量モデル。ダウンロード容量とメモリ使用量を最小限に抑えられ、低スペックLinuxやCPU環境でも素早く応答します。',
    strengths: ['ダウンロード容量・メモリ消費が最小クラス', '低スペックLinux・CPU環境で高速', '印字がはっきりしたレシートに最適']
  },
  {
    id: 'onnx-community/Qwen3-VL-2B-Instruct-ONNX',
    name: 'Qwen3-VL 2B Instruct ONNX（軽量・多言語OCR強化）',
    tier: '軽量・OCR強化',
    license: 'Apache 2.0（無料）',
    approxSize: '約1.6〜2.4GB',
    recommendedRam: '4GB以上',
    summary: 'OCR能力を強化した2Bマルチモーダルモデル。省メモリでありながら文字認識と表・明細の対応付けをバランスよくこなします。',
    strengths: ['省メモリとOCR認識力の両立', '明細行と金額の対応付けがしやすい', '中規模Linuxサーバーに適合']
  },
  {
    id: 'onnx-community/gemma-3-4b-it-ONNX',
    name: 'Gemma 3 4B IT ONNX（自然文・献立提案向け）',
    tier: '自然文・献立特化',
    license: 'Gemma Terms（無料利用可）',
    approxSize: '約3.0〜4.2GB',
    recommendedRam: '8GB以上',
    summary: 'GoogleのGemma 3（4B）画像対応モデル。献立候補や家計アドバイスの自然な日本語生成に強みがあります。',
    strengths: ['自然な日本語文章・献立提案が得意', '画像＋テキストのマルチモーダル対応', 'メモリ8GB以上の環境向け']
  }
];

const MODELS_CACHE_DIR = path.resolve(__dirname, 'models');
const TESSDATA_CACHE_DIR = path.resolve(__dirname, 'tessdata');

let tfProcessor = null;
let tfModel = null;
let tfLoadedKey = null;
let tfLoadingPromise = null;
let activeModelOverride = '';
let activeDeviceOverride = '';
let lastLoadError = '';
let tesseractWorker = null;
let inferenceQueue = Promise.resolve();

function enqueueInference(taskFn) {
  const next = inferenceQueue.then(taskFn, taskFn);
  inferenceQueue = next.catch(() => {});
  return next;
}

function isValidCalendarDate(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function safeCleanText(val, maxLen = 100) {
  return String(val ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

// レシート記載の個人情報・カード番号・電話番号などの自動マスキング（#16）
function maskSensitiveReceiptText(text) {
  let out = String(text || '');
  out = out.replace(/\b(?:\d[ -]*?){13,16}\b/g, (m) => {
    const digits = m.replace(/\D/g, '');
    return `****-****-****-${digits.slice(-4)}`;
  });
  out = out.replace(/(?:0\d{1,3}[-(]\d{1,4}[-)]\d{3,4}|\b0[789]0[-]?\d{4}[-]?\d{4}\b)/g, '***-****-****');
  out = out.replace(/(?:会員|ポイント|カード)\s*(?:No\.?|番号)?\s*[:：]?\s*[A-Z0-9*#-]{8,}/gi, (line) => {
    const tail = line.replace(/\D/g, '').slice(-4);
    return `会員番号: ****${tail}`;
  });
  return out;
}

function clampAmount(val, min = 0, max = 100000000, fallback = 0) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isAllowedModelId(modelId) {
  const clean = safeCleanText(modelId, 120);
  if (!clean) return false;
  if (FREE_MODEL_CATALOG.some((m) => m.id === clean)) return true;
  return ['onnx-community/', 'Xenova/'].some((prefix) => clean.startsWith(prefix));
}

function configureModelRuntime({ modelId = '', device = '' } = {}) {
  let changed = false;
  if (typeof modelId === 'string' && modelId.trim()) {
    const cleanId = safeCleanText(modelId, 120);
    if (isAllowedModelId(cleanId) && cleanId !== activeModelOverride) {
      activeModelOverride = cleanId;
      changed = true;
    }
  }
  if (typeof device === 'string' && device.trim()) {
    const cleanDev = safeCleanText(device, 20);
    if (['cpu', 'webgpu', 'cuda', 'dml'].includes(cleanDev) && cleanDev !== activeDeviceOverride) {
      activeDeviceOverride = cleanDev;
      changed = true;
    }
  }
  if (changed && !tfLoadingPromise) {
    tfProcessor = null;
    tfModel = null;
    tfLoadedKey = null;
  }
  return resolveModelConfig();
}

function resolveModelConfig() {
  const rawModelId = activeModelOverride || process.env.LOCAL_ONNX_MODEL || 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX';
  const modelId = isAllowedModelId(rawModelId)
    ? safeCleanText(rawModelId, 120)
    : 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX';
  const rawDevice = activeDeviceOverride || process.env.LOCAL_ONNX_DEVICE || 'cpu';
  const device = ['cpu', 'webgpu', 'cuda', 'dml'].includes(rawDevice) ? rawDevice : 'cpu';
  return { modelId, device, cacheKey: `${modelId}::${device}` };
}

function getDirSizeMB(dirPath) {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  const walk = (p) => {
    for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch {}
      }
    }
  };
  walk(dirPath);
  return Number((total / (1024 * 1024)).toFixed(1));
}

function getModelCacheStatusList() {
  return FREE_MODEL_CATALOG.map((meta) => {
    const parts = meta.id.split('/');
    const localDir = parts.length === 2 ? path.join(MODELS_CACHE_DIR, parts[0], parts[1]) : path.join(MODELS_CACHE_DIR, meta.id);
    const hasCache = fs.existsSync(localDir) && getDirSizeMB(localDir) > 5;
    const sizeMB = hasCache ? getDirSizeMB(localDir) : 0;
    return {
      ...meta,
      downloaded: hasCache,
      sizeMB
    };
  });
}

function getOcrEngineStatus() {
  const { modelId, device, cacheKey } = resolveModelConfig();
  const catalog = getModelCacheStatusList();
  const activeMeta = catalog.find((m) => m.id === modelId) || null;
  return {
    modelId,
    device,
    activeMeta,
    catalog,
    transformersLoaded: Boolean(tfModel && tfProcessor && tfLoadedKey === cacheKey),
    transformersLoading: Boolean(tfLoadingPromise),
    tesseractLoaded: Boolean(tesseractWorker),
    modelsCacheMB: getDirSizeMB(MODELS_CACHE_DIR),
    tessdataCacheMB: getDirSizeMB(TESSDATA_CACHE_DIR),
    lastError: lastLoadError
  };
}

async function getTransformersEngine(explicitModelId = '') {
  if (explicitModelId) configureModelRuntime({ modelId: explicitModelId });
  const { modelId, device, cacheKey } = resolveModelConfig();
  if (tfModel && tfProcessor && tfLoadedKey === cacheKey) {
    return { processor: tfProcessor, model: tfModel, modelId };
  }
  if (tfLoadingPromise) return tfLoadingPromise;

  tfLoadingPromise = (async () => {
    try {
      lastLoadError = '';
      fs.mkdirSync(MODELS_CACHE_DIR, { recursive: true });
      const { AutoProcessor, AutoModelForImageTextToText, env } = await import('@huggingface/transformers');
      env.cacheDir = MODELS_CACHE_DIR;
      const proc = await AutoProcessor.from_pretrained(modelId);
      const mdl = await AutoModelForImageTextToText.from_pretrained(modelId, {
        device,
        dtype: { embed_tokens: 'q4', vision_encoder: 'q4', decoder_model_merged: 'q4' }
      });
      tfProcessor = proc;
      tfModel = mdl;
      tfLoadedKey = cacheKey;
      return { processor: tfProcessor, model: tfModel, modelId };
    } catch (err) {
      lastLoadError = err.message || String(err);
      throw err;
    } finally {
      tfLoadingPromise = null;
    }
  })();

  return tfLoadingPromise;
}

async function preloadOcrEngine(engine = 'transformers', modelId = '') {
  if (engine === 'tesseract') {
    if (!tesseractWorker) {
      fs.mkdirSync(TESSDATA_CACHE_DIR, { recursive: true });
      tesseractWorker = await createWorker(['eng', 'jpn'], 1, { cachePath: TESSDATA_CACHE_DIR });
    }
    return getOcrEngineStatus();
  }
  await getTransformersEngine(modelId);
  return getOcrEngineStatus();
}

function normalizeStoreName(storeInput, knownStores = []) {
  let storeClean = safeCleanText(storeInput, 80);
  if (!storeClean || !Array.isArray(knownStores) || knownStores.length === 0) return storeClean;
  const exact = knownStores.find((ks) => ks && ks.toLowerCase() === storeClean.toLowerCase());
  if (exact) return exact;
  const partial = knownStores.find((ks) => ks && ks.length >= 2 && (storeClean.includes(ks) || ks.includes(storeClean)));
  return partial || storeClean;
}

function normalizeItemName(itemName, knownItems = []) {
  const clean = safeCleanText(itemName, 100);
  if (!clean || !Array.isArray(knownItems) || knownItems.length === 0) return clean;
  const exact = knownItems.find((ki) => ki && ki.toLowerCase() === clean.toLowerCase());
  if (exact) return exact;
  return clean;
}

function normalizeParsedData(parsed, engineName, rawText = '', activeCategories = CATEGORIES, activePayments = PAYMENT_METHODS, options = {}) {
  const src = parsed && typeof parsed === 'object' ? parsed : {};
  const numOrNull = (v) => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.min(100000000, Math.max(-100000000, Math.round(n)));
  };

  const safeCats = Array.isArray(activeCategories) && activeCategories.length > 0 ? activeCategories : CATEGORIES;
  const safePays = Array.isArray(activePayments) && activePayments.length > 0 ? activePayments : PAYMENT_METHODS;
  const rawItems = Array.isArray(src.items) ? src.items.slice(0, 200) : [];

  const normalizedItems = rawItems
    .filter((it) => it && typeof it === 'object')
    .map((it) => ({
      name: normalizeItemName(it.name, options.knownItems),
      unitPrice: clampAmount(it.unitPrice, -10000000, 10000000, 0),
      qty: clampAmount(it.qty, 1, 9999, 1),
      taxMode: ['inc', 'ex8', 'ex10'].includes(it.taxMode) ? it.taxMode : 'inc',
      discountVal: clampAmount(it.discountVal, 0, 10000000, 0),
      discountType: it.discountType === 'percent' ? 'percent' : 'yen',
      category: safeCats.includes(it.category) ? it.category : (safeCats[safeCats.length - 1] || 'その他'),
      storage: STORAGES.includes(it.storage) ? it.storage : '冷蔵'
    }))
    .filter((it) => it.name);

  const maskedRawText = maskSensitiveReceiptText(safeCleanText(rawText, 8000));

  return {
    engine: safeCleanText(engineName, 80),
    date: isValidCalendarDate(src.date) ? src.date : '',
    store: normalizeStoreName(src.store, options.knownStores),
    paymentMethod: safePays.includes(src.paymentMethod) ? src.paymentMethod : (safePays[0] || '現金'),
    overallDiscount: clampAmount(src.overallDiscount, 0, 10000000, 0),
    overallDiscountReason: safeCleanText(src.overallDiscountReason, 100),
    rewardPoints: clampAmount(src.rewardPoints, 0, 10000000, 0),
    taxType: src.taxType === '外税' ? '外税' : '内税',
    tax8Base: numOrNull(src.tax8Base),
    tax8Amount: numOrNull(src.tax8Amount),
    tax10Base: numOrNull(src.tax10Base),
    tax10Amount: numOrNull(src.tax10Amount),
    total: numOrNull(src.total),
    items: normalizedItems,
    rawText: maskedRawText
  };
}

async function runTransformersInference(filePath, options = {}) {
  const { RawImage } = await import('@huggingface/transformers');
  const { processor, model, modelId } = await getTransformersEngine(options.modelId || '');
  const activeCategories = Array.isArray(options.categories) && options.categories.length > 0 ? options.categories : CATEGORIES;
  const activePayments = Array.isArray(options.paymentMethods) && options.paymentMethods.length > 0 ? options.paymentMethods : PAYMENT_METHODS;

  let image = await RawImage.read(filePath);
  const maxSide = clampAmount(options.maxSide || process.env.OCR_MAX_IMAGE_SIDE || 1260, 480, 2400, 1260);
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
  "rewardPoints": 今回のレシートで付与・還元されたポイントやキャッシュバック相当額（整数、なければ0）,
  "taxType": "内税" または "外税",
  "tax8Base": 8%対象額の整数またはnull,
  "tax8Amount": 8%消費税額の整数またはnull,
  "tax10Base": 10%対象額の整数またはnull,
  "tax10Amount": 10%消費税額の整数またはnull,
  "total": 最終合計金額の整数またはnull,
  "items": [
    {
      "name": "商品名",
      "unitPrice": 単価の整数（返品・返金行ならマイナス整数も可）,
      "qty": 数量の整数,
      "taxMode": "inc" または "ex8" または "ex10",
      "discountVal": 個別商品の値引き額（整数、なければ0）,
      "discountType": "yen" または "percent",
      "category": "${activeCategories.join(' / ')} のいずれか1つ",
      "storage": "冷蔵" または "冷凍" または "常温"
    }
  ]
}`;

  const messages = [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text: prompt }] }];
  const chatText = processor.apply_chat_template(messages, { add_generation_prompt: true });
  const inputs = await processor(chatText, [image]);
  const generatedIds = await model.generate({ ...inputs, max_new_tokens: 1280, do_sample: false });
  const promptLen = inputs.input_ids.dims.at(-1);
  const trimmedIds = generatedIds.slice(null, [promptLen, null]);
  const rawOutput = processor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';
  const match = rawOutput.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('モデル出力からJSONを抽出できませんでした');
  const parsed = JSON.parse(match[0]);
  return normalizeParsedData(parsed, `transformers.js (${modelId})`, rawOutput, activeCategories, activePayments, options);
}

function parseWithTransformersJS(filePath, options = {}) {
  return enqueueInference(() => runTransformersInference(filePath, options));
}

async function parseWithTesseract(filePath, options = {}) {
  if (!tesseractWorker) {
    fs.mkdirSync(TESSDATA_CACHE_DIR, { recursive: true });
    tesseractWorker = await createWorker(['eng', 'jpn'], 1, { cachePath: TESSDATA_CACHE_DIR });
  }
  const { data } = await tesseractWorker.recognize(filePath);
  const rawText = data.text || '';
  const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean);

  let date = '';
  for (const line of lines) {
    const m = line.match(/(20\d{2})\s*[\/\-年.]\s*(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})/);
    if (m) {
      const candidate = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      if (isValidCalendarDate(candidate)) { date = candidate; break; }
    }
  }

  let store = '';
  for (const line of lines.slice(0, 6)) {
    if (/^(TEL|電話|領収|レシート|登録番号|T\d{13}|20\d{2})/i.test(line)) continue;
    if (/^[\d\-\s:\/¥\\]+$/.test(line)) continue;
    if (line.length >= 2) { store = line; break; }
  }

  let paymentMethod = '現金';
  if (/PayPay|楽天ペイ|d払い|au\s*PAY|メルペイ|バーコード/i.test(rawText)) paymentMethod = 'PayPay・QR決済';
  else if (/クレジット|VISA|Master|JCB|AMEX|一括/i.test(rawText)) paymentMethod = 'クレジットカード';
  else if (/Suica|PASMO|ICOCA|iD|QUICPay|WAON|nanaco|楽天Edy/i.test(rawText)) paymentMethod = '電子マネー・交通系IC';

  const taxType = /外税|税別/.test(rawText) && !/内税/.test(rawText) ? '外税' : '内税';
  let tax8Base = null, tax8Amount = null, tax10Base = null, tax10Amount = null;
  let overallDiscount = 0, overallDiscountReason = '', rewardPoints = 0, total = null;
  const items = [];

  for (const line of lines) {
    const m8 = line.match(/8%\s*(?:対象|課税)[^\d]*([0-9,]+)/);
    if (m8) tax8Base = Number(m8[1].replace(/,/g, ''));
    const t8 = line.match(/(?:内|外)?(?:消費税|税)[^\d]*8%[^\d]*([0-9,]+)/) || line.match(/8%[^\d]*(?:内|外)?(?:消費税|税)[^\d]*([0-9,]+)/);
    if (t8) tax8Amount = Number(t8[1].replace(/,/g, ''));
    const m10 = line.match(/10%\s*(?:対象|課税)[^\d]*([0-9,]+)/);
    if (m10) tax10Base = Number(m10[1].replace(/,/g, ''));
    const t10 = line.match(/(?:内|外)?(?:消費税|税)[^\d]*10%[^\d]*([0-9,]+)/) || line.match(/10%[^\d]*(?:内|外)?(?:消費税|税)[^\d]*([0-9,]+)/);
    if (t10) tax10Amount = Number(t10[1].replace(/,/g, ''));

    if (/(ポイント付与|獲得ポイント|還元)/.test(line)) {
      const pm = line.match(/([0-9,]{1,6})\s*(?:pt|ポイント|円)?/i);
      if (pm) rewardPoints += Number(pm[1].replace(/,/g, ''));
    }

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
    const m = line.match(/^(.+?)\s+([-−▲]?[¥\\￥]?\s*[0-9,]{2,6})\s*(円|[*※軽外内])?$/);
    if (!m) continue;
    const name = m[1].replace(/^[*※軽\s]+/, '').trim();
    const price = Number(m[2].replace(/[−▲¥\\￥,\s]/g, (ch) => (ch === '−' || ch === '▲' ? '-' : '')));
    if (name && price !== 0 && Math.abs(price) <= 200000 && !/^\d+$/.test(name)) {
      items.push({
        name, unitPrice: price, qty: 1,
        taxMode: /[*※軽]/.test(m[3] || '') ? 'ex8' : 'inc',
        discountVal: 0, discountType: 'yen', category: 'その他', storage: '冷蔵'
      });
    }
  }

  const activeCategories = Array.isArray(options.categories) && options.categories.length > 0 ? options.categories : CATEGORIES;
  const activePayments = Array.isArray(options.paymentMethods) && options.paymentMethods.length > 0 ? options.paymentMethods : PAYMENT_METHODS;

  return normalizeParsedData(
    { date, store, paymentMethod, overallDiscount, overallDiscountReason, rewardPoints, taxType, tax8Base, tax8Amount, tax10Base, tax10Amount, total, items },
    'tesseract (fallback)',
    rawText,
    activeCategories,
    activePayments,
    options
  );
}

async function recognizeReceipt(filePath, preferredEngine = 'auto', options = {}) {
  if (preferredEngine === 'tesseract') return parseWithTesseract(filePath, options);
  return parseWithTransformersJS(filePath, options);
}

function sanitizeMenuList(rawMenus) {
  if (!Array.isArray(rawMenus)) return [];
  return rawMenus.slice(0, 5).filter((m) => m && typeof m === 'object').map((m) => ({
    title: safeCleanText(m.title, 80) || 'おすすめ家庭料理',
    time: safeCleanText(m.time, 30) || '約15分',
    description: safeCleanText(m.description, 400),
    missingItems: Array.isArray(m.missingItems)
      ? m.missingItems.slice(0, 10).map((x) => safeCleanText(x, 50)).filter(Boolean)
      : []
  })).filter((m) => m.description);
}

async function generateMenuCandidates(ingredients = [], prefs = {}) {
  const rawList = Array.isArray(ingredients) ? ingredients : [];
  const excluded = new Set(
    String(prefs?.excludeItems || '')
      .split(/[,\s、/]+/)
      .map((x) => safeCleanText(x, 50).toLowerCase())
      .filter(Boolean)
  );
  const cleanList = rawList
    .map((s) => safeCleanText(s, 60))
    .filter((s) => s && !excluded.has(s.toLowerCase()))
    .slice(0, 20);
  if (cleanList.length === 0) throw new Error('対象となる食材がありません');

  const maxTime = safeCleanText(prefs?.maxTime || '指定なし', 30);
  const cookingStyle = safeCleanText(prefs?.cookingStyle || '指定なし', 40);
  const genre = safeCleanText(prefs?.genre || '指定なし', 40);
  const nutritionGoal = safeCleanText(prefs?.nutritionGoal || 'バランス重視', 40);
  const condLines = [
    maxTime !== '指定なし' ? `希望調理時間: ${maxTime}` : '',
    cookingStyle !== '指定なし' ? `調理法・条件: ${cookingStyle}` : '',
    genre !== '指定なし' ? `ジャンル: ${genre}` : '',
    nutritionGoal !== 'バランス重視' ? `栄養・健康条件: ${nutritionGoal}` : '',
    excluded.size > 0 ? `除外食材: ${[...excluded].join('、')}` : ''
  ].filter(Boolean);

  if (tfModel && tfProcessor) {
    try {
      const res = await enqueueInference(async () => {
        const prompt = `冷蔵庫にある次の食材を優先的に使い切る家庭料理のメニュー候補を3つ考え、以下のJSON形式のみを出力してください。
食材: ${cleanList.join('、')}
${condLines.length > 0 ? `条件:\n${condLines.join('\n')}\n` : ''}{
  "menus": [
    {
      "title": "料理名",
      "time": "調理時間（例: 約10分）",
      "description": "使用する食材と簡単な作り方・味付けのポイント",
      "missingItems": ["買い足すとさらに美味しくなる食材1", "食材2"]
    }
  ]
}`;
        const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
        const chatText = tfProcessor.apply_chat_template(messages, { add_generation_prompt: true });
        const inputs = await tfProcessor(chatText);
        const generatedIds = await model.generate({ ...inputs, max_new_tokens: 768, do_sample: false });
        const promptLen = inputs.input_ids.dims.at(-1);
        const trimmedIds = generatedIds.slice(null, [promptLen, null]);
        const rawOutput = tfProcessor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';
        const match = rawOutput.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          const validMenus = sanitizeMenuList(parsed.menus);
          if (validMenus.length > 0) return { source: `ローカルAI (${modelId || 'ONNX'})`, menus: validMenus };
        }
        return null;
      });
      if (res) return res;
    } catch (e) {
      console.warn('[AI Menu Fallback]', e.message);
    }
  }

  const mainItem = cleanList[0];
  const secondItem = cleanList[1] || cleanList[0];
  const allJoined = cleanList.slice(0, 4).join('・');
  const timeLabel = maxTime !== '指定なし' ? maxTime : '約12分';
  const stylePrefix = cookingStyle !== '指定なし' ? `【${cookingStyle}】` : '';
  const genrePrefix = genre !== '指定なし' ? `${genre}風 ` : '';
  const nutriNote = nutritionGoal !== 'バランス重視' ? `（${nutritionGoal}を意識）` : '';

  return {
    source: `スマート献立提案${condLines.length > 0 ? `（${condLines.join(' / ')}）` : ''}`,
    menus: sanitizeMenuList([
      {
        title: `${stylePrefix}${genrePrefix}${allJoined}のスピード炒め`,
        time: timeLabel,
        description: `${stylePrefix}冷蔵庫の「${allJoined}」を使い、${maxTime !== '指定なし' ? `${maxTime}以内で手早く` : '短時間で'}仕上げるメイン料理です${nutriNote}。`,
        missingItems: ['キャベツ', 'もやし'].filter((x) => !excluded.has(x.toLowerCase()))
      },
      {
        title: `${stylePrefix}${mainItem}と${secondItem}の具だくさんスープ`,
        time: '約10分',
        description: `「${mainItem}」と「${secondItem}」を一口大にして煮込むだけ${nutriNote}。余り食材を無駄なく使い切れます。`,
        missingItems: ['豆腐', '長ねぎ'].filter((x) => !excluded.has(x.toLowerCase()))
      },
      {
        title: `${stylePrefix}${mainItem}の卵とじ・アレンジ焼き`,
        time: '約15分',
        description: `「${mainItem}」をメインにした手軽な一皿${nutriNote}。味付けを変えて飽きずに楽しめます。`,
        missingItems: ['卵', 'ピザ用チーズ'].filter((x) => !excluded.has(x.toLowerCase()))
      }
    ])
  };
}

async function diagnoseHousehold({ period, mode, receipts = [], incomes = [], settings = {} }) {
  const safeMode = ['month', 'year', 'all'].includes(mode) ? mode : 'month';
  const safePeriod = safeCleanText(period, 10);
  const matchPeriod = (d) => {
    if (!isValidCalendarDate(d)) return false;
    if (safeMode === 'all') return true;
    return d.startsWith(safePeriod);
  };

  const calcSub = (it) => {
    const base = Math.max(1, Number(it.qty) || 1) * (Number(it.unitPrice) || 0);
    const disc = Math.max(0, Number(it.discountVal) || 0);
    const after = it.discountType === 'percent' ? Math.round(base * (1 - Math.min(100, disc) / 100)) : (base >= 0 ? Math.max(0, base - disc) : base + disc);
    if (it.taxMode === 'ex8') return Math.floor(after * 1.08);
    if (it.taxMode === 'ex10') return Math.floor(after * 1.10);
    return after;
  };

  const getTot = (r) => {
    if (r.manualTotal !== '' && r.manualTotal !== null && r.manualTotal !== undefined && !isNaN(Number(r.manualTotal))) {
      return Number(r.manualTotal);
    }
    const s = (r.items || []).reduce((acc, it) => acc + calcSub(it), 0);
    return s - Math.max(0, Number(r.overallDiscount) || 0);
  };

  const getReward = (r) => Math.max(0, Number(r.rewardPoints) || 0);

  const confirmedReceipts = (Array.isArray(receipts) ? receipts : []).filter((r) => r && !r.isDraft);
  const targetReceipts = confirmedReceipts.filter((r) => matchPeriod(r.date));
  const targetIncomes = (Array.isArray(incomes) ? incomes : []).filter((i) => i && matchPeriod(i.date));

  const totalIncome = targetIncomes.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const totalExpense = targetReceipts.reduce((s, r) => s + getTot(r), 0);
  const totalReward = targetReceipts.reduce((s, r) => s + getReward(r), 0);
  const netExpense = totalExpense - totalReward;
  const balance = totalIncome - netExpense;

  const catTotals = {};
  let wastedAmt = 0, wastedCount = 0;
  const wastedNames = {};

  targetReceipts.forEach((r) => {
    (r.items || []).forEach((it) => {
      const sub = calcSub(it);
      const cat = safeCleanText(it.category, 30) || 'その他';
      catTotals[cat] = (catTotals[cat] || 0) + sub;
      if (it.status === 'wasted') {
        wastedAmt += sub;
        wastedCount += 1;
        const n = safeCleanText(it.name, 60);
        if (n) wastedNames[n] = (wastedNames[n] || 0) + 1;
      }
    });
  });

  const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
  const topCat = sortedCats[0];
  const budget = Number(settings?.monthlyBudget) || 0;

  let prevMonthText = '';
  let prevYearText = '';
  if (safeMode === 'month' && /^\d{4}-\d{2}$/.test(safePeriod)) {
    const [y, m] = safePeriod.split('-').map(Number);
    const prevD = new Date(Date.UTC(y, m - 2, 1));
    const prevYm = `${prevD.getUTCFullYear()}-${String(prevD.getUTCMonth() + 1).padStart(2, '0')}`;
    const prevSpend = confirmedReceipts.filter((r) => (r.date || '').startsWith(prevYm)).reduce((s, r) => s + (getTot(r) - getReward(r)), 0);
    if (prevSpend > 0) {
      const diff = netExpense - prevSpend;
      prevMonthText = `・前月（${prevYm}）実質支出比: ${diff >= 0 ? `+¥${diff.toLocaleString()}（増加）` : `-¥${Math.abs(diff).toLocaleString()}（減少）`}`;
    }
    const prevYearYm = `${y - 1}-${String(m).padStart(2, '0')}`;
    const prevYearSpend = confirmedReceipts.filter((r) => (r.date || '').startsWith(prevYearYm)).reduce((s, r) => s + (getTot(r) - getReward(r)), 0);
    if (prevYearSpend > 0) {
      const yDiff = netExpense - prevYearSpend;
      prevYearText = `・前年同月（${prevYearYm}）実質支出比: ${yDiff >= 0 ? `+¥${yDiff.toLocaleString()}` : `-¥${Math.abs(yDiff).toLocaleString()}`}`;
    }
  }

  const lines = [
    `【${safeMode === 'all' ? '全期間' : safeMode === 'year' ? `${safePeriod}年` : safePeriod} 家計診断サマリー】`,
    `・総収入: ¥${totalIncome.toLocaleString()} ／ 総支出: ¥${totalExpense.toLocaleString()}（ポイント還元: ¥${totalReward.toLocaleString()}pt ／ 実質支出: ¥${netExpense.toLocaleString()}）`,
    `・実質収支差額: ${balance >= 0 ? '+' : ''}¥${balance.toLocaleString()}`,
    prevMonthText,
    prevYearText,
    safeMode === 'month' && budget > 0
      ? `・月間予算（¥${budget.toLocaleString()}）に対して: ${netExpense <= budget ? `残り ¥${(budget - netExpense).toLocaleString()} の黒字ペースです。` : `¥${(netExpense - budget).toLocaleString()} 予算を超過しています。`}`
      : '',
    '',
    '【支出傾向と節約ポイント】',
    topCat
      ? `1. 最大の支出カテゴリは「${topCat[0]}」（¥${topCat[1].toLocaleString()} / 全体の${totalExpense > 0 ? Math.round((topCat[1] / totalExpense) * 100) : 0}%）です。`
      : '1. まだ支出データが少ないため、レシート登録を続けて傾向を把握しましょう。',
    wastedCount > 0
      ? `2. 食品廃棄ロスが ${wastedCount}点（¥${wastedAmt.toLocaleString()}）発生しています。特に「${Object.keys(wastedNames).slice(0, 3).join('・')}」は購入量や保存方法を見直しましょう。`
      : '2. 食品廃棄ロスはゼロです！食材を無駄なく使い切れています。'
  ].filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== ''));

  return { report: lines.join('\n') };
}

module.exports = {
  recognizeReceipt,
  generateMenuCandidates,
  diagnoseHousehold,
  getOcrEngineStatus,
  preloadOcrEngine,
  configureModelRuntime,
  FREE_MODEL_CATALOG
};