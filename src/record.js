'use strict';
// The record format: turns stored bytes into values.
//   NULL -> null, INTEGER -> bigint, REAL -> number, TEXT -> string, BLOB -> Buffer.
// A TEXT that is cut short or is not valid in the database's encoding becomes a Part, and so does a
// BLOB that is cut short, so neither can be mistaken for the whole value.

const { isUtf8 } = require('node:buffer');
const { corrupt } = require('./pager');

class Part {
  constructor(kind, bytes, size, encoding) {
    this.kind = kind;                // 'text' or 'blob'
    this.bytes = bytes;              // what was read
    this.size = size;                // bytes stored
    this.encoding = encoding;
  }
  get cut() { return this.bytes.length < this.size; }
  // Readable text. Bytes that are not valid become U+FFFD, and `invalid` says so.
  get text() { return decode(this.bytes, this.encoding); }
  get invalid() { return this.kind === 'text' && !validText(this.bytes, this.encoding, decode(this.bytes, this.encoding)); }
}

function decode(buf, encoding) {
  if (encoding === 'utf8') return buf.toString('utf8');
  const even = buf.length & ~1;
  if (encoding === 'utf16le') return buf.toString('utf16le', 0, even);
  return Buffer.from(buf.subarray(0, even)).swap16().toString('utf16le');
}

function validText(buf, encoding, text) {
  return encoding === 'utf8' ? isUtf8(buf) : buf.length % 2 === 0 && text.isWellFormed();
}

function encode(text, encoding) {
  if (encoding === 'utf8') return Buffer.from(text, 'utf8');
  const buf = Buffer.from(text, 'utf16le');
  return encoding === 'utf16be' ? buf.swap16() : buf;
}

// UTF-16 to UTF-8 exactly as SQLite does it, malformed input included: a surrogate is joined with
// whatever unit follows. Needed only to order such text the way SQLite orders it.
function sqliteUtf8(buf, encoding) {
  const out = [], n = buf.length & ~1;
  const unit = (i) => (encoding === 'utf16le' ? buf[i] | buf[i + 1] << 8 : buf[i] << 8 | buf[i + 1]);
  for (let i = 0; i < n;) {
    let c = unit(i);
    i += 2;
    if (c >= 0xd800 && c < 0xe000 && i < n) {
      c = (unit(i) & 0x3ff) + ((c & 0x3f) << 10) + (((c & 0x3c0) + 0x40) << 10);
      i += 2;
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 + (c >> 6), 0x80 + (c & 0x3f));
    else if (c < 0x10000) out.push(0xe0 + (c >> 12), 0x80 + (c >> 6 & 0x3f), 0x80 + (c & 0x3f));
    else out.push(0xf0 + (c >> 18 & 7), 0x80 + (c >> 12 & 0x3f), 0x80 + (c >> 6 & 0x3f), 0x80 + (c & 0x3f));
  }
  return Buffer.from(out);
}

// A cut may fall inside a character. Drop the incomplete end.
function wholeCharacters(buf, encoding) {
  let n = buf.length;
  if (encoding !== 'utf8') {
    n &= ~1;
    if (n >= 2) {
      const high = encoding === 'utf16le' ? buf[n - 1] : buf[n - 2];
      if (high >= 0xd8 && high <= 0xdb) n -= 2;
    }
    return buf.subarray(0, n);
  }
  let back = 0;
  while (back < 3 && back < n && (buf[n - 1 - back] & 0xc0) === 0x80) back++;
  if (back < n) {
    const lead = buf[n - 1 - back];
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (need > back + 1) n -= back + 1;
  }
  return buf.subarray(0, n);
}

// Unsigned varint as a Number (sizes, serial types). Returns the value; varint.end holds the next offset.
function varint(buf, at) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const b = buf[at + i];
    if (b === undefined) throw corrupt('a record ends too early.');
    v = v * 128 + (b & 0x7f);
    if (b < 0x80) { varint.end = at + i + 1; return v; }
  }
  const last = buf[at + 8];
  if (last === undefined) throw corrupt('a record ends too early.');
  varint.end = at + 9;
  return v * 256 + last;
}

// Signed 64-bit varint (row ids).
function varint64(buf, at) {
  const v = varint(buf, at);
  if (varint.end - at < 8) return BigInt(v);
  let big = 0n;
  const end = varint.end;
  for (let i = at; i < end; i++) big = i - at === 8 ? big << 8n | BigInt(buf[i]) : big << 7n | BigInt(buf[i] & 0x7f);
  return BigInt.asIntN(64, big);
}

const SIZES = [0, 1, 2, 3, 4, 6, 8, 8, 0, 0];
function serialSize(type) {
  if (type < 10) return SIZES[type];
  if (type < 12) throw corrupt(`a record uses the reserved value type ${type}.`);
  return Math.floor((type - 12) / 2);
}

function integer(type, buf, at) {
  switch (type) {
    case 1: return BigInt(buf.readInt8(at));
    case 2: return BigInt(buf.readInt16BE(at));
    case 3: return BigInt(buf.readIntBE(at, 3));
    case 4: return BigInt(buf.readInt32BE(at));
    case 5: return BigInt(buf.readIntBE(at, 6));
    case 6: return buf.readBigInt64BE(at);
    case 8: return 0n;
    default: return 1n;
  }
}

// `have` is how many bytes of the value are present at `at`; less than its size when it was cut.
function value(type, buf, at, have, encoding) {
  if (type === 0) return null;
  if (type === 7) {
    const v = buf.readDoubleBE(at);
    return Number.isNaN(v) ? null : v;             // SQLite reads a stored NaN as NULL
  }
  if (type < 10) return integer(type, buf, at);
  const size = serialSize(type);
  let bytes = buf.subarray(at, at + have);
  if (type % 2 === 0) return have < size ? new Part('blob', bytes, size) : bytes;
  if (have < size) return new Part('text', wholeCharacters(bytes, encoding), size, encoding);
  const text = decode(bytes, encoding);
  return validText(bytes, encoding, text) ? text : new Part('text', bytes, size, encoding);
}

module.exports = { Part, varint, varint64, serialSize, value, encode, decode, sqliteUtf8 };
