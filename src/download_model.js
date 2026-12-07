require('dotenv').config();
const path = require('path');

async function main() {
  const modelId = (process.env.LOCAL_ONNX_MODEL || 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX').trim();
  const cacheDir = path.join(__dirname, 'models');

  console.log(`モデルをダウンロードします: ${modelId}`);
  console.log(`保存先: ${cacheDir}\n`);

  const { AutoProcessor, AutoModelForImageTextToText, env } = await import('@huggingface/transformers');
  env.cacheDir = cacheDir;

  const progress_callback = (info) => {
    if (info.status === 'progress' && info.total) {
      const pct = ((info.loaded / info.total) * 100).toFixed(1);
      process.stdout.write(`\r[DL] ${info.file} : ${pct}% (${Math.round(info.loaded / 1024 / 1024)}MB / ${Math.round(info.total / 1024 / 1024)}MB)   `);
    } else if (info.status === 'done') {
      process.stdout.write(`\r[完了] ${info.file}                                        \n`);
    }
  };

  await AutoProcessor.from_pretrained(modelId, { progress_callback });
  await AutoModelForImageTextToText.from_pretrained(modelId, {
    dtype: {
      embed_tokens: 'q4',
      vision_encoder: 'q4',
      decoder_model_merged: 'q4'
    },
    progress_callback
  });

  console.log('\nすべてのモデルファイルの準備が完了しました！');
}

main().catch((err) => {
  console.error('\nダウンロードエラー:', err);
  process.exit(1);
});