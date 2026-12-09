#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
const encFileArg = args[0];
const outFileArg = args[1];
const passphrase = process.env.BACKUP_ENCRYPT_KEY || args[2] || '';

if (!encFileArg || !outFileArg || !passphrase) {
  console.error('使い方: BACKUP_ENCRYPT_KEY="鍵" node decrypt-backup.js <入力.enc> <出力.db>');
  console.error('または: node decrypt-backup.js <入力.enc> <出力.db> <鍵>');
  process.exit(1);
}

const raw = fs.readFileSync(path.resolve(encFileArg));
const magic = raw.subarray(0, 8).toString('ascii');
if (magic !== 'RMBKENC1') {
  console.error('エラー: 対応していない暗号化フォーマットです');
  process.exit(1);
}

const salt = raw.subarray(8, 24);
const iv = raw.subarray(24, 36);
const authTag = raw.subarray(36, 52);
const ciphertext = raw.subarray(52);

const key = crypto.scryptSync(passphrase, salt, 32);
const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
decipher.setAuthTag(authTag);

try {
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  fs.writeFileSync(path.resolve(outFileArg), decrypted);
  try { fs.chmodSync(path.resolve(outFileArg), 0o600); } catch {}
  console.log(`復号完了: ${outFileArg} (${decrypted.length} bytes)`);
} catch (err) {
  console.error('復号に失敗しました（鍵が間違っているかファイルが破損しています）:', err.message);
  process.exit(1);
}