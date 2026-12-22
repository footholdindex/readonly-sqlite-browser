'use strict';
// How values are written: in the grid, on the clipboard, in CSV and in the value panel.

const { Part } = require('./record');

// Shortest text that reads back as the same number, always recognisable as a REAL.
function realToText(v) {
  if (v === Infinity) return 'Inf';
  if (v === -Infinity) return '-Inf';
  if (Object.is(v, -0)) return '-0.0';
  const s = String(v);
  return /^-?\d+$/.test(s) ? s + '.0' : s;
}

const isBlob = (v) => Buffer.isBuffer(v) || (v instanceof Part && v.kind === 'blob');

// Bytes of one CSV field (RFC 4180). NULL is empty; an empty text is "", so the two stay apart.
// Text that is not valid UTF-8 keeps its original bytes. Blobs are written as X'..' hex.
function csvField(v) {
  if (v === null) return Buffer.alloc(0);
  if (typeof v === 'bigint') return Buffer.from(String(v));
  if (typeof v === 'number') return Buffer.from(realToText(v));
  if (Buffer.isBuffer(v)) return Buffer.from(`X'${v.toString('hex')}'`);
  const bytes = v instanceof Part && v.encoding === 'utf8' ? v.bytes : Buffer.from(v instanceof Part ? v.text : v, 'utf8');
  if (bytes.length && !/[",\r\n]|^[ \t]|[ \t]$/.test(bytes.toString('latin1'))) return bytes;
  const parts = [Buffer.from('"')];
  let from = 0;
  for (let q = bytes.indexOf(34); q >= 0; q = bytes.indexOf(34, q + 1)) {
    parts.push(bytes.subarray(from, q + 1));
    from = q;
  }
  parts.push(bytes.subarray(from), Buffer.from('"'));
  return Buffer.concat(parts);
}

function csvRow(values) {
  const out = [];
  values.forEach((v, i) => { if (i) out.push(Buffer.from(',')); out.push(csvField(v)); });
  out.push(Buffer.from('\r\n'));
  return Buffer.concat(out);
}

// One cell for a tab-separated copy; quoted only when tabs, line breaks or a leading quote need it.
function tsvField(v) {
  if (v === null) return '';
  const s = plain(v);
  return /[\t\r\n]|^"/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function plain(v) {
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'number') return realToText(v);
  if (Buffer.isBuffer(v)) return `X'${v.toString('hex')}'`;
  return v.text;
}

// A value as JSON text. Integers keep every digit; blobs become { "$blob": hex }.
function jsonValue(v) {
  if (v === null) return 'null';
  if (typeof v === 'bigint') return String(v);
  if (typeof v === 'number') return Number.isFinite(v) ? realToText(v) : JSON.stringify(realToText(v));
  if (Buffer.isBuffer(v)) return `{"$blob":"${v.toString('hex')}"}`;
  return JSON.stringify(plain(v));
}

// Indents JSON without rebuilding it, so long numbers, repeated keys and escapes stay as stored.
// Returns null when the text is not a JSON object or array.
function indentJson(text) {
  if (!/^\s*[[{]/.test(text)) return null;
  try { JSON.parse(text); } catch { return null; }
  let out = '', depth = 0;
  const line = () => '\n' + '  '.repeat(depth);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let e = i + 1;
      while (text[e] !== '"') e += text[e] === '\\' ? 2 : 1;
      out += text.slice(i, e + 1);
      i = e;
    } else if (c === '{' || c === '[') {
      const m = /^\s*[}\]]/.exec(text.slice(i + 1, i + 200));
      if (m) { out += c + m[0].trim(); i += m[0].length; } else { depth++; out += c + line(); }
    } else if (c === '}' || c === ']') { depth--; out += line() + c; }
    else if (c === ',') out += c + line();
    else if (c === ':') out += ': ';
    else if (!/\s/.test(c)) out += c;
  }
  return out;
}

function imageType(b) {
  if (b.length < 12) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const head = b.toString('latin1', 0, 12);
  if (head.startsWith('GIF8')) return 'image/gif';
  if (head.startsWith('RIFF') && head.endsWith('WEBP')) return 'image/webp';
  return null;
}

module.exports = { realToText, isBlob, csvField, csvRow, tsvField, plain, jsonValue, indentJson, imageType };
