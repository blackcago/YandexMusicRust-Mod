'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

// 32-byte key (matches src/app_bundle.rs)
const KEY = Buffer.from([
  0x59, 0x4d, 0x2d, 0x52, 0x75, 0x73, 0x74, 0x2d,
  0x41, 0x70, 0x70, 0x2d, 0x42, 0x75, 0x6e, 0x64,
  0x6c, 0x65, 0x2d, 0x4b, 0x65, 0x79, 0x2d, 0x32,
  0x30, 0x32, 0x36, 0x21, 0x40, 0x23, 0x24, 0x25,
]);

function rotl32(v, n) {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function chachaQuarter(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
}

function chacha20Xor(data, key, nonce12) {
  const out = Buffer.allocUnsafe(data.length);
  const state = new Uint32Array(16);
  const work = new Uint32Array(16);
  const block = Buffer.allocUnsafe(64);

  const initConstants = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
  for (let i = 0; i < 4; i++) state[i] = initConstants[i];
  for (let i = 0; i < 8; i++) state[4 + i] = key.readUInt32LE(i * 4);
  state[13] = nonce12.readUInt32LE(0);
  state[14] = nonce12.readUInt32LE(4);
  state[15] = nonce12.readUInt32LE(8);

  let counter = 0;
  for (let offset = 0; offset < data.length; offset += 64) {
    state[12] = counter >>> 0;
    work.set(state);
    for (let r = 0; r < 10; r++) {
      chachaQuarter(work, 0, 4, 8, 12);
      chachaQuarter(work, 1, 5, 9, 13);
      chachaQuarter(work, 2, 6, 10, 14);
      chachaQuarter(work, 3, 7, 11, 15);
      chachaQuarter(work, 0, 5, 10, 15);
      chachaQuarter(work, 1, 6, 11, 12);
      chachaQuarter(work, 2, 7, 8, 13);
      chachaQuarter(work, 3, 4, 9, 14);
    }
    for (let i = 0; i < 16; i++) {
      block.writeUInt32LE((work[i] + state[i]) >>> 0, i * 4);
    }
    const end = Math.min(64, data.length - offset);
    for (let i = 0; i < end; i++) {
      out[offset + i] = data[offset + i] ^ block[i];
    }
    counter++;
  }
  return out;
}

function walkFiles(dir, baseDir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, baseDir, out);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      out.push({ rel, full });
    }
  }
  return out;
}

function main() {
  const projectDir = __dirname;
  const appDir = path.join(projectDir, 'app');
  const outPath = path.join(projectDir, 'app.dat');

  if (!fs.existsSync(appDir)) {
    console.error('Папка app не найдена:', appDir);
    process.exit(1);
  }

  const files = walkFiles(appDir, appDir);
  const parts = [];
  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(files.length, 0);
  parts.push(countBuf);

  for (const f of files) {
    const pathBuf = Buffer.from(f.rel, 'utf8');
    const dataBuf = fs.readFileSync(f.full);
    const hdr = Buffer.alloc(6);
    hdr.writeUInt16LE(pathBuf.length, 0);
    hdr.writeUInt32LE(dataBuf.length, 2);
    parts.push(hdr, pathBuf, dataBuf);
  }

  const rawArchive = Buffer.concat(parts);
  const compressed = zlib.deflateSync(rawArchive, { level: 6 });
  const nonce = crypto.randomBytes(12);
  const encrypted = chacha20Xor(compressed, KEY, nonce);

  const magic = Buffer.from('YMENC1\0\0', 'ascii');
  const finalBuf = Buffer.concat([magic, nonce, encrypted]);
  fs.writeFileSync(outPath, finalBuf);

  console.log(
    `Packed ${files.length} files -> app.dat (${(finalBuf.length / 1024 / 1024).toFixed(2)} MB)`
  );
}

main();
