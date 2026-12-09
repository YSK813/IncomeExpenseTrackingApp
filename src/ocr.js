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

const MODELS_CACHE_DIR = path.resolve(__dirname, 'models');
const TESSDATA_CACHE_DIR = path.resolve(__dirname, 'tessdata');

let tfProcessor = null;
let tfModel = null;
let tfLoadedKey = null;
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

function clampAmount(val, min = 0, max = 100000000, fallback = 0) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function getTransformersEngine() {
  const allowedModelPrefixes = ['onnx-community/', 'Xenova/'];
  const rawModelId = safeCleanText(process.env.LOCAL_ONNX_MODEL || 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX', 120);
  const modelId = allowedModelPrefixes.some((p) => rawModelId.startsWith(p))
    ? rawModelId
    : 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX';
  const rawDevice = safeCleanText(process.env.LOCAL_ONNX_DEVICE || 'cpu', 20);
  const device = ['cpu', 'webgpu', 'cuda', 'dml'].includes(rawDevice) ? rawDevice : 'cpu';
  const cacheKey = `${modelId}::${device}`;

  if (tfModel && tfProcessor && tfLoadedKey === cacheKey) {
    return { processor: tfProcessor, model: tfModel, modelId };
  }

  fs.mkdirSync(MODELS_CACHE_DIR, { recursive: true });
  console.log(`[OCR] ローカルモデルをメモリにロード中... (${modelId} / device=${device})`);
  const { AutoProcessor, AutoModelForImageTextToText, env } = await import('@huggingface/transformers');
  env.cacheDir = MODELS_CACHE_DIR;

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

function normalizeParsedData(parsed, engineName, rawText = '', activeCategories = CATEGORIES, activePayments = PAYMENT_METHODS) {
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
      name: safeCleanText(it.name, 100),
      unitPrice: clampAmount(it.unitPrice, 0, 10000000, 0),
      qty: clampAmount(it.qty, 1, 9999, 1),
      taxMode: ['inc', 'ex8', 'ex10'].includes(it.taxMode) ? it.taxMode : 'inc',
      discountVal: clampAmount(it.discountVal, 0, 10000000, 0),
      discountType: it.discountType === 'percent' ? 'percent' : 'yen',
      category: safeCats.includes(it.category) ? it.category : (safeCats[safeCats.length - 1] || 'その他'),
      storage: STORAGES.includes(it.storage) ? it.storage : '冷蔵'
    }))
    .filter((it) => it.name);

  return {
    engine: safeCleanText(engineName, 80),
    date: isValidCalendarDate(src.date) ? src.date : '',
    store: safeCleanText(src.store, 80),
    paymentMethod: safePays.includes(src.paymentMethod) ? src.paymentMethod : (safePays[0] || '現金'),
    overallDiscount: clampAmount(src.overallDiscount, 0, 10000000, 0),
    overallDiscountReason: safeCleanText(src.overallDiscountReason, 100),
    taxType: src.taxType === '外税' ? '外税' : '内税',
    tax8Base: numOrNull(src.tax8Base),
    tax8Amount: numOrNull(src.tax8Amount),
    tax10Base: numOrNull(src.tax10Base),
    tax10Amount: numOrNull(src.tax10Amount),
    total: numOrNull(src.total),
    items: normalizedItems,
    rawText: safeCleanText(rawText, 8000)
  };
}

async function runTransformersInference(filePath, options = {}) {
  const { RawImage } = await import('@huggingface/transformers');
  const { processor, model, modelId } = await getTransformersEngine();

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

  const messages = [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text: prompt }] }];
  const chatText = processor.apply_chat_template(messages, { add_generation_prompt: true });
  const inputs = await processor(chatText, [image]);
  const generatedIds = await model.generate({ ...inputs, max_new_tokens: 1280, do_sample: false });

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

function parseWithTransformersJS(filePath, options = {}) {
  return enqueueInference(() => runTransformersInference(filePath, options));
}

let tesseractWorker = null;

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
      if (isValidCalendarDate(candidate)) {
        date = candidate;
        break;
      }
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
  let overallDiscount = 0;
  let overallDiscountReason = '';
  let total = null;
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

  const activeCategories = Array.isArray(options.categories) && options.categories.length > 0 ? options.categories : CATEGORIES;
  const activePayments = Array.isArray(options.paymentMethods) && options.paymentMethods.length > 0 ? options.paymentMethods : PAYMENT_METHODS;

  return normalizeParsedData(
    { date, store, paymentMethod, overallDiscount, overallDiscountReason, taxType, tax8Base, tax8Amount, tax10Base, tax10Amount, total, items },
    'tesseract (fallback)',
    rawText,
    activeCategories,
    activePayments
  );
}

async function recognizeReceipt(filePath, preferredEngine = 'auto', options = {}) {
  if (preferredEngine === 'tesseract') {
    return parseWithTesseract(filePath, options);
  }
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

async function generateMenuCandidates(ingredients = []) {
  const cleanList = (Array.isArray(ingredients) ? ingredients : [])
    .map((s) => safeCleanText(s, 60))
    .filter(Boolean)
    .slice(0, 20);
  if (cleanList.length === 0) {
    throw new Error('対象となる食材がありません');
  }

  if (tfModel && tfProcessor) {
    try {
      const res = await enqueueInference(async () => {
        const prompt = `冷蔵庫にある次の食材を優先的に使い切る家庭料理のメニュー候補を3つ考え、以下のJSON形式のみを出力してください。
食材: ${cleanList.join('、')}
{
  "menus": [
    {
      "title": "料理名（主菜＋副菜など）",
      "time": "調理時間（例: 約15分）",
      "description": "使用する食材と簡単な作り方・味付けのポイント",
      "missingItems": ["買い足すとさらに美味しくなる食材1", "食材2"]
    }
  ]
}`;
        const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
        const chatText = tfProcessor.apply_chat_template(messages, { add_generation_prompt: true });
        const inputs = await tfProcessor(chatText);
        const generatedIds = await tfModel.generate({ ...inputs, max_new_tokens: 768, do_sample: false });
        const promptLen = inputs.input_ids.dims.at(-1);
        const trimmedIds = generatedIds.slice(null, [promptLen, null]);
        const rawOutput = tfProcessor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';
        const match = rawOutput.match(/\{[\s\S]*\}/);
        if (match) {
          const parsed = JSON.parse(match[0]);
          const validMenus = sanitizeMenuList(parsed.menus);
          if (validMenus.length > 0) {
            return { source: 'ローカルAI (Qwen2.5-VL)', menus: validMenus };
          }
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

  return {
    source: 'スマート献立提案',
    menus: sanitizeMenuList([
      {
        title: `${allJoined}の甘辛スタミナ炒め`,
        time: '約12分',
        description: `冷蔵庫の「${allJoined}」を食べやすい大きさに切り、ごま油で炒めて醤油・みりん・砂糖（または焼肉のタレ）で絡めるメインおかずです。`,
        missingItems: ['キャベツ', 'もやし']
      },
      {
        title: `${mainItem}と${secondItem}の具だくさん味噌汁（または中華スープ）`,
        time: '約10分',
        description: `余りがちな「${mainItem}」と「${secondItem}」を一口大にして煮込むだけ。汁物にすることで野菜やタンパク質を一度に無理なく消費できます。`,
        missingItems: ['豆腐', '長ねぎ']
      },
      {
        title: `${mainItem}のふんわり卵とじ丼 / チーズ焼き`,
        time: '約15分',
        description: `「${mainItem}」をめんつゆでさっと煮て溶き卵でとじるか、耐熱皿に並べてチーズをのせトースターで焼き目をつける時短メニューです。`,
        missingItems: ['卵', 'ピザ用チーズ']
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
    const base = Math.max(1, Number(it.qty) || 1) * Math.max(0, Number(it.unitPrice) || 0);
    const disc = Math.max(0, Number(it.discountVal) || 0);
    const after = it.discountType === 'percent' ? Math.round(base * (1 - Math.min(100, disc) / 100)) : Math.max(0, base - disc);
    if (it.taxMode === 'ex8') return Math.floor(after * 1.08);
    if (it.taxMode === 'ex10') return Math.floor(after * 1.10);
    return after;
  };

  const getTot = (r) => {
    if (r.manualTotal !== '' && r.manualTotal !== null && r.manualTotal !== undefined && !isNaN(Number(r.manualTotal))) {
      return Number(r.manualTotal);
    }
    const s = (r.items || []).reduce((acc, it) => acc + calcSub(it), 0);
    return Math.max(0, s - (Math.max(0, Number(r.overallDiscount) || 0)));
  };

  const confirmedReceipts = (Array.isArray(receipts) ? receipts : []).filter((r) => r && !r.isDraft);
  const targetReceipts = confirmedReceipts.filter((r) => matchPeriod(r.date));
  const targetIncomes = (Array.isArray(incomes) ? incomes : []).filter((i) => i && matchPeriod(i.date));

  const totalIncome = targetIncomes.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const totalExpense = targetReceipts.reduce((s, r) => s + getTot(r), 0);
  const balance = totalIncome - totalExpense;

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

  let prevDiffText = '';
  if (safeMode === 'month' && /^\d{4}-\d{2}$/.test(safePeriod)) {
    const [y, m] = safePeriod.split('-').map(Number);
    const prevD = new Date(Date.UTC(y, m - 2, 1));
    const prevYm = `${prevD.getUTCFullYear()}-${String(prevD.getUTCMonth() + 1).padStart(2, '0')}`;
    const prevSpend = confirmedReceipts.filter((r) => (r.date || '').startsWith(prevYm)).reduce((s, r) => s + getTot(r), 0);
    if (prevSpend > 0) {
      const diff = totalExpense - prevSpend;
      prevDiffText = `・前月（${prevYm}）比: ${diff >= 0 ? `+¥${diff.toLocaleString()}（増加傾向）` : `-¥${Math.abs(diff).toLocaleString()}（節約達成）`}`;
    }
  }

  const lines = [
    `【${safeMode === 'all' ? '全期間' : safeMode === 'year' ? `${safePeriod}年` : safePeriod} 家計診断サマリー】`,
    `・総収入: ¥${totalIncome.toLocaleString()} ／ 総支出: ¥${totalExpense.toLocaleString()}（収支差額: ${balance >= 0 ? '+' : ''}¥${balance.toLocaleString()}）`,
    prevDiffText,
    safeMode === 'month' && budget > 0
      ? `・月間予算（¥${budget.toLocaleString()}）に対して: ${totalExpense <= budget ? `残り ¥${(budget - totalExpense).toLocaleString()} の黒字ペースです。` : `¥${(totalExpense - budget).toLocaleString()} 予算を超過しています。`}`
      : '',
    '',
    '【支出傾向と節約ポイント】',
    topCat
      ? `1. 最大の支出カテゴリは「${topCat[0]}」（¥${topCat[1].toLocaleString()} / 全体の${totalExpense > 0 ? Math.round((topCat[1] / totalExpense) * 100) : 0}%）です。底値トラッカーで最安店舗を確認しながらまとめ買いすると効果的です。`
      : '1. まだ支出データが少ないため、まずはレシート登録を続けて傾向を把握しましょう。',
    wastedCount > 0
      ? `2. 食品廃棄ロスが ${wastedCount}点（¥${wastedAmt.toLocaleString()}）発生しています。特に「${Object.keys(wastedNames).slice(0, 3).join('・')}」は購入量を減らすか冷凍保存をご活用ください。`
      : '2. 食品廃棄ロスはゼロです！食材を無駄なく使い切れており素晴らしい管理状態です。',
    '3. 定例買い物テンプレートや店舗の特売日通知を活用することで、衝動買いを防ぎつつポイント還元を最大化できます。'
  ].filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== ''));

  return { report: lines.join('\n') };
}

module.exports = {
  recognizeReceipt,
  generateMenuCandidates,
  diagnoseHousehold
};