'use strict';
// Draws icon.png (256x256): the pages of a file as rows of blocks, with only the few that were read lit up.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const N = 256, S = 4, px = Buffer.alloc((N * 4 + 1) * N);
const lit = new Set(['1,1', '2,1', '3,1', '1,3', '4,4']);
// Rounded box test, sampled S x S per pixel for smooth edges.
const inside = (x, y, x0, y0, w, h, r) => { const dx = Math.max(x0 + r - x, x - (x0 + w - r), 0), dy = Math.max(y0 + r - y, y - (y0 + h - r), 0); return x >= x0 && x <= x0 + w && y >= y0 && y <= y0 + h && dx * dx + dy * dy <= r * r; };
for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
  let sum = [0, 0, 0, 0];
  for (let k = 0; k < S * S; k++) {
    const u = x + (k % S + .5) / S, v = y + (Math.floor(k / S) + .5) / S;
    if (!inside(u, v, 8, 8, 240, 240, 44)) continue;
    let c = [18, 52, 59];
    for (let r = 0; r < 6; r++) for (let q = 0; q < 6; q++) if (inside(u, v, 34 + q * 32, 34 + r * 32, 26, 26, 5)) c = lit.has(`${q},${r}`) ? [255, 196, 61] : [44, 92, 101];
    sum = [sum[0] + c[0], sum[1] + c[1], sum[2] + c[2], sum[3] + 1];
  }
  const o = y * (N * 4 + 1) + 1 + x * 4;
  for (let i = 0; i < 3; i++) px[o + i] = sum[3] ? Math.round(sum[i] / sum[3]) : 0;
  px[o + 3] = Math.round(sum[3] / (S * S) * 255);
}
const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type), data]), len = Buffer.alloc(4), crc = Buffer.alloc(4); len.writeUInt32BE(data.length); crc.writeUInt32BE(zlib.crc32(b)); return Buffer.concat([len, b, crc]); };
const head = Buffer.alloc(13); head.writeUInt32BE(N, 0); head.writeUInt32BE(N, 4); head[8] = 8; head[9] = 6;
fs.writeFileSync(path.join(__dirname, '..', 'icon.png'), Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(px, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
