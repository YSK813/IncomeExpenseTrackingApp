#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const args = process.argv.slice(2);
const encFileArg = args[0];
const outArg = args[1];
const passphrase = process.env.BACKUP_ENCRYPT_KEY || args[2] || '';

if (!encFileArg || !outArg || !passphrase) {
  console.error('使い方: BACKUP_ENCRYPT_KEY="鍵" node decrypt-backup.js <入力ファイル> <出力先(.db または 展開ディレクトリ)>');
  process.exit(1);
}

const raw = fs.readFileSync(path.resolve(encFileArg));
const magic = raw.subarray(0, 8).toString('ascii');

let decrypted;
if (magic === 'RMBKENC1') {
  const salt = raw.subarray(8, 24);
  const iv = raw.subarray(24, 36);
  const authTag = raw.subarray(36, 52);
  const ciphertext = raw.subarray(52);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
} else {
  decrypted = raw;
}

if (decrypted.subarray(0, 8).toString('ascii') === 'RMBKARC1') {
  const jsonBuf = zlib.gunzipSync(decrypted.subarray(8));
  const archive = JSON.parse(jsonBuf.toString('utf8'));
  const outDir = path.resolve(outArg);
  fs.mkdirSync(path.join(outDir, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'receipts.db'), Buffer.from(archive.dbBase64, 'base64'));
  for (const [fname, b64] of Object.entries(archive.uploads || {})) {
    fs.writeFileSync(path.join(outDir, 'uploads', path.basename(fname)), Buffer.from(b64, 'base64'));
  }
  console.log(`フルバックアップ展開完了: ${outDir} (画像 ${Object.keys(archive.uploads || {}).length} 件)`);
} else {
  const outPath = path.resolve(outArg);
  fs.writeFileSync(outPath, decrypted);
  try { fs.chmodSync(outPath, 0o600); } catch {}
  console.log(`DBファイル復号完了: ${outPath} (${decrypted.length} bytes)`);
}