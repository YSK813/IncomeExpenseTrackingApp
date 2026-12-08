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

// ローカルVLM（Qwen2.5-VL等）を遅延ロードし、モデルID・デバイス変更時は再初期化する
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

  // Qwen2.5-VL 系のパッチサイズ（28px）に合わせてサイズを整える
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

function parseWithTransformersJS(filePath, options = {}) {
  const task = () => runTransformersInference(filePath, options);
  inferenceQueue = inferenceQueue.then(task, task);
  return inferenceQueue;
}

// --- フォールバック用 Tesseract.js ---
let tesseractWorker = null;

async function parseWithTesseract(filePath, options = {}) {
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

// --- テキスト形式のクイックレシピ提案 ---
async function suggestRecipes(ingredients = []) {
  const cleanList = ingredients.map((s) => String(s || '').trim()).filter(Boolean);
  if (cleanList.length === 0) {
    throw new Error('食材を1つ以上選択してください');
  }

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

  const joined = cleanList.join('・');
  const text = [
    `1. 【${joined}の具だくさん炒め】\n   ごま油またはサラダ油で火の通りにくい順に炒め、鶏ガラスープの素・醤油・塩こしょうで調味（約10分）`,
    `2. 【${joined}のほっこり味噌汁 / コンソメスープ】\n   食べやすい大きさに切って出汁で煮るだけで、複数の余り食材を一度に消費可能（約12分）`,
    `3. 【${joined}のチーズ焼き / 卵とじ丼】\n   めんつゆでさっと煮て溶き卵でとじるか、耐熱皿に入れてチーズをのせてトースターで焼く（約15分）`
  ].join('\n\n');

  return { source: 'クイック献立提案', text };
}

// --- AIによるメニュー候補（主菜・副菜＋買い足し食材抽出） ---
async function generateMenuCandidates(ingredients = []) {
  const cleanList = ingredients.map((s) => String(s || '').trim()).filter(Boolean);
  if (cleanList.length === 0) {
    throw new Error('対象となる食材がありません');
  }

  if (tfModel && tfProcessor) {
    try {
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
        if (Array.isArray(parsed.menus) && parsed.menus.length > 0) {
          return { source: 'ローカルAI (Qwen2.5-VL)', menus: parsed.menus };
        }
      }
    } catch (e) {
      console.warn('[AI Menu Fallback]', e.message);
    }
  }

  const mainItem = cleanList[0];
  const secondItem = cleanList[1] || cleanList[0];
  const allJoined = cleanList.slice(0, 4).join('・');

  const menus = [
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
  ];

  return { source: 'スマート献立提案', menus };
}

// --- AIによる家計診断＆節約アドバイス ---
async function diagnoseHousehold({ period, mode, receipts = [], incomes = [], settings = {} }) {
  const matchPeriod = (d) => {
    if (!d) return false;
    if (mode === 'all') return true;
    return d.startsWith(period);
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

  const targetReceipts = receipts.filter((r) => matchPeriod(r.date));
  const targetIncomes = incomes.filter((i) => matchPeriod(i.date));

  const totalIncome = targetIncomes.reduce((s, i) => s + (Number(i.amount) || 0), 0);
  const totalExpense = targetReceipts.reduce((s, r) => s + getTot(r), 0);
  const balance = totalIncome - totalExpense;

  const catTotals = {};
  let wastedAmt = 0;
  let wastedCount = 0;
  const wastedNames = {};

  targetReceipts.forEach((r) => {
    (r.items || []).forEach((it) => {
      const sub = calcSub(it);
      const cat = it.category || 'その他';
      catTotals[cat] = (catTotals[cat] || 0) + sub;
      if (it.status === 'wasted') {
        wastedAmt += sub;
        wastedCount += 1;
        wastedNames[it.name] = (wastedNames[it.name] || 0) + 1;
      }
    });
  });

  const sortedCats = Object.entries(catTotals).sort((a, b) => b[1] - a[1]);
  const topCat = sortedCats[0];
  const budget = Number(settings.monthlyBudget) || 0;

  let prevDiffText = '';
  if (mode === 'month' && /^\d{4}-\d{2}$/.test(period)) {
    const [y, m] = period.split('-').map(Number);
    const prevD = new Date(y, m - 2, 1);
    const prevYm = `${prevD.getFullYear()}-${String(prevD.getMonth() + 1).padStart(2, '0')}`;
    const prevSpend = receipts.filter((r) => (r.date || '').startsWith(prevYm)).reduce((s, r) => s + getTot(r), 0);
    if (prevSpend > 0) {
      const diff = totalExpense - prevSpend;
      prevDiffText = `・前月（${prevYm}）比: ${diff >= 0 ? `+¥${diff.toLocaleString()}（増加傾向）` : `-¥${Math.abs(diff).toLocaleString()}（節約達成）`}`;
    }
  }

  const lines = [
    `【${mode === 'all' ? '全期間' : mode === 'year' ? `${period}年` : period} 家計診断サマリー】`,
    `・総収入: ¥${totalIncome.toLocaleString()} ／ 総支出: ¥${totalExpense.toLocaleString()}（収支差額: ${balance >= 0 ? '+' : ''}¥${balance.toLocaleString()}）`,
    prevDiffText,
    mode === 'month' && budget > 0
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
  suggestRecipes,
  generateMenuCandidates,
  diagnoseHousehold
};