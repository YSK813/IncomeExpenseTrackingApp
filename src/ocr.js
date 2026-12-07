let tfProcessor = null;
let tfModel = null;
let tfModelIdLoaded = null;

async function parseWithTransformersJS(filePath) {
  const modelId = (process.env.LOCAL_ONNX_MODEL || 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX').trim();
  const device = (process.env.LOCAL_ONNX_DEVICE || 'cpu').trim(); // NVIDIA GPU環境なら 'cuda' も指定可

  const { AutoProcessor, AutoModelForImageTextToText, RawImage, env } = await import('@huggingface/transformers');

  // ダウンロードしたモデルをプロジェクト内の models/ フォルダに保存
  env.cacheDir = path.join(__dirname, 'models');

  if (!tfModel || !tfProcessor || tfModelIdLoaded !== modelId) {
    tfProcessor = await AutoProcessor.from_pretrained(modelId);
    tfModel = await AutoModelForImageTextToText.from_pretrained(modelId, {
      device,
      dtype: {
        embed_tokens: 'fp16',
        vision_encoder: 'fp16',
        decoder_model_merged: 'q4'
      }
    });
    tfModelIdLoaded = modelId;
  }

  const image = await RawImage.read(filePath);
  const prompt = `この日本のレシート画像を読み取り、以下のJSON形式のみを出力してください（説明文は不要）。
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
ルール: 小計・合計・消費税・お預り・お釣り行は items から除外。軽減税率（* や ※ マーク付きの税抜価格）は taxMode を "ex8" にする。`;

  const messages = [
    {
      role: 'user',
      content: [
        { type: 'image' },
        { type: 'text', text: prompt }
      ]
    }
  ];

  const text = tfProcessor.apply_chat_template(messages, { add_generation_prompt: true });
  const inputs = await tfProcessor(text, [image]);

  const generatedIds = await tfModel.generate({
    ...inputs,
    max_new_tokens: 1024,
    do_sample: false
  });

  // 入力プロンプト部分を除いた生成トークンだけをデコード
  const promptLen = inputs.input_ids.dims.at(-1);
  const trimmedIds = generatedIds.slice(null, [promptLen, null]);
  const rawOutput = tfProcessor.batch_decode(trimmedIds, { skip_special_tokens: true })[0] || '';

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