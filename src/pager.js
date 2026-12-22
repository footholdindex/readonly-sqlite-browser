'use strict';
// One consistent picture of a database: which bytes make up page N right now.
// Format: https://www.sqlite.org/fileformat2.html (sections 1.3 header, 3 rollback journal, 4 write-ahead log).

const { isDeepStrictEqual } = require('node:util');

const CACHE_BYTES = 32 * 1024 * 1024;
const RUN_BYTES = 1024 * 1024;       // largest single read when pages lie next to each other
const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const JOURNAL_MAGIC = Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class DatabaseError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const corrupt = (message) => new DatabaseError('CORRUPT', `The database file is damaged: ${message}`);

const validPageSize = (n) => n >= 512 && n <= 65536 && (n & (n - 1)) === 0;

// Bits of information per byte: about 8 for encrypted data, far less for text or an ordinary binary file.
function entropy(buf) {
  const count = new Uint32Array(256);
  for (const b of buf) count[b]++;
  let bits = 0;
  for (const c of count) if (c) bits -= (c / buf.length) * Math.log2(c / buf.length);
  return bits;
}

function refuse(first) {
  const head = first.toString('latin1', 0, 48);
  if (head.startsWith('** This file contains an SQLite 2')) {
    return new DatabaseError('OLD', 'This is an SQLite 2 database. Only SQLite 3 files can be read; convert it with the sqlite and sqlite3 command-line tools.');
  }
  if (first.length >= 512 && entropy(first.subarray(0, 4096)) > (first.length >= 4096 ? 7.8 : 7.2)) {
    return new DatabaseError('ENCRYPTED', 'This file does not start like an SQLite database, and its bytes look random. It is probably encrypted (for example with SQLCipher) or compressed. Encrypted databases cannot be read here.');
  }
  return new DatabaseError('NOTADB', 'This is not an SQLite 3 database: the file does not start with "SQLite format 3".');
}

function parseHeader(buf) {
  if (buf.length < 100 || !buf.subarray(0, 16).equals(MAGIC)) throw refuse(buf);
  let pageSize = buf.readUInt16BE(16);
  if (pageSize === 1) pageSize = 65536;
  const reserved = buf[20];
  if (buf[19] > 2) throw new DatabaseError('NEWER', `This database needs a newer reader (file format ${buf[19]}).`);
  if (!validPageSize(pageSize)) throw corrupt(`its header gives an impossible page size (${pageSize}).`);
  if (pageSize - reserved < 480) throw corrupt('its header reserves too much of every page.');
  if (buf[21] !== 64 || buf[22] !== 32 || buf[23] !== 32) throw corrupt('its header has impossible payload limits.');
  const encoding = buf.readUInt32BE(56);
  const format = buf.readUInt32BE(44);
  if (encoding > 3) throw corrupt(`its header names an unknown text encoding (${encoding}).`);
  if (format > 4) throw new DatabaseError('NEWER', `This database uses schema format ${format}, which is newer than this reader.`);
  return {
    pageSize, reserved, usable: pageSize - reserved, wal: buf[19] === 2,
    changes: buf.readUInt32BE(24), pages: buf.readUInt32BE(28), freePages: buf.readUInt32BE(36),
    schemaCookie: buf.readUInt32BE(40), format, autoVacuum: buf.readUInt32BE(52) !== 0,
    encoding: encoding === 2 ? 'utf16le' : encoding === 3 ? 'utf16be' : 'utf8',
    userVersion: buf.readInt32BE(60), applicationId: buf.readUInt32BE(68),
    versionValidFor: buf.readUInt32BE(92), sqliteVersion: buf.readUInt32BE(96),
  };
}

// The checksum of the write-ahead log, continued from s. `big` tells how its 32-bit words are stored.
function walChecksum(buf, from, to, big, s) {
  let s0 = s[0] | 0, s1 = s[1] | 0;
  if (big) {
    for (let i = from; i < to; i += 8) {
      s0 = (s0 + buf.readInt32BE(i) + s1) | 0;
      s1 = (s1 + buf.readInt32BE(i + 4) + s0) | 0;
    }
  } else {
    for (let i = from; i < to; i += 8) {
      s0 = (s0 + (buf[i] | buf[i + 1] << 8 | buf[i + 2] << 16 | buf[i + 3] << 24) + s1) | 0;
      s1 = (s1 + (buf[i + 4] | buf[i + 5] << 8 | buf[i + 6] << 16 | buf[i + 7] << 24) + s0) | 0;
    }
  }
  s[0] = s0; s[1] = s1;
}

// Committed pages in the write-ahead log: page number -> offset of its newest committed copy.
async function readWal(files, size, signal) {
  if (size < 32) return null;
  const head = await files.read('wal', 0, 32);
  if (head.length < 32) return null;
  const magic = head.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return null;
  const big = magic === 0x377f0683;
  const pageSize = head.readUInt32BE(8);
  if (!validPageSize(pageSize)) return null;
  const sum = [0, 0];
  walChecksum(head, 0, 24, big, sum);
  if (sum[0] !== head.readInt32BE(24) || sum[1] !== head.readInt32BE(28)) return null;
  if (head.readUInt32BE(4) !== 3007000) throw new DatabaseError('NEWER', 'The write-ahead log beside this database has an unknown version.');
  const frame = 24 + pageSize;
  const perRead = Math.max(1, Math.floor(4 * 1024 * 1024 / frame));
  const pages = new Map();
  let pending = [], committed = 0, nPages = 0, frames = 0, at = 32;
  scan: while (at + frame <= size) {
    signal?.throwIfAborted();
    const buf = await files.read('wal', at, Math.min(perRead, Math.floor((size - at) / frame)) * frame);
    if (buf.length < frame) break;
    for (let o = 0; o + frame <= buf.length; o += frame) {
      const pgno = buf.readUInt32BE(o);
      if (!pgno || buf.compare(head, 16, 24, o + 8, o + 16)) break scan;
      walChecksum(buf, o, o + 8, big, sum);
      walChecksum(buf, o + 24, o + frame, big, sum);
      if (sum[0] !== buf.readInt32BE(o + 16) || sum[1] !== buf.readInt32BE(o + 20)) break scan;
      pending.push(pgno, at + o + 24);
      frames++;
      const commit = buf.readUInt32BE(o + 4);
      if (commit) {
        for (let i = 0; i < pending.length; i += 2) pages.set(pending[i], pending[i + 1]);
        pending = [];
        committed = frames;
        nPages = commit;
      }
    }
    at += buf.length - buf.length % frame;
  }
  return { head: Buffer.from(head), pageSize, pages, nPages, frames: committed };
}

// A journal left by an unfinished transaction holds the original pages. SQLite would copy them back
// into the file; here they are only read in place of the changed ones.
async function readJournal(files, size, signal) {
  if (size < 28) return null;
  const head = await files.read('journal', 0, 28);
  if (head.length < 28 || head[0] === 0) return null;
  if (!head.subarray(0, 8).equals(JOURNAL_MAGIC)) return null;
  // A transaction over several files names a super-journal at the end. Once that file is gone the
  // transaction was committed, and this journal is a leftover.
  if (await superJournalGone(files, size)) return null;
  const pages = new Map();
  let at = 0, first = null;
  outer: while (at + 28 <= size) {
    const h = await files.read('journal', at, 28);
    if (h.length < 28 || !h.subarray(0, 8).equals(JOURNAL_MAGIC)) break;
    let count = h.readUInt32BE(8);
    const nonce = h.readUInt32BE(12);
    if (!first) {
      first = { nPages: h.readUInt32BE(16), sector: h.readUInt32BE(20), pageSize: h.readUInt32BE(24) || 0 };
      if (!validPageSize(first.pageSize) || first.sector < 32 || first.sector > 65536 || (first.sector & (first.sector - 1))) return null;
    }
    const record = first.pageSize + 8;
    at += first.sector;
    if (count === 0xffffffff) count = Math.floor((size - at) / record);
    while (count > 0) {
      signal?.throwIfAborted();
      const n = Math.min(count, Math.max(1, Math.floor(4 * 1024 * 1024 / record)));
      const buf = await files.read('journal', at, n * record);
      for (let i = 0; i < n; i++) {
        const o = i * record;
        if (o + record > buf.length) break outer;
        const pgno = buf.readUInt32BE(o);
        let sum = nonce;
        for (let x = first.pageSize - 200; x > 0; x -= 200) sum = (sum + buf[o + 4 + x]) >>> 0;
        if (!pgno || sum !== buf.readUInt32BE(o + 4 + first.pageSize)) break outer;
        if (!pages.has(pgno)) pages.set(pgno, at + o + 4);
      }
      at += n * record;
      count -= n;
    }
    at = Math.ceil(at / first.sector) * first.sector;
  }
  return first && { ...first, pages };
}

async function superJournalGone(files, size) {
  if (size < 16) return false;
  const tail = await files.read('journal', size - 16, 16);
  if (tail.length < 16 || !tail.subarray(8).equals(JOURNAL_MAGIC)) return false;
  const length = tail.readUInt32BE(0);
  if (!length || length > 4096 || length > size - 16) return false;
  const name = await files.read('journal', size - 16 - length, length);
  let sum = 0;
  for (const b of name) sum = (sum + (b << 24 >> 24)) >>> 0;
  if (sum !== tail.readUInt32BE(4) || !files.paths) return false;
  return !require('node:fs').existsSync(name.toString('utf8').replace(/\0+$/, ''));
}

class Snapshot {
  // Gives up with BUSY after a few seconds, so a view can say so instead of waiting without end.
  static async open(files, signal, until = Date.now() + 4000) {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      await files.refresh();
      const before = await files.stat();
      // A write within the clock's resolution of our stat could leave the same time. Let it pass first.
      if (before.racy && attempt < 6) { await sleep(60); continue; }
      let snap, failure;
      try { snap = await Snapshot.load(files, before, signal); } catch (e) { failure = e; }
      if (snap ? await snap.valid() : isDeepStrictEqual(strip(await files.stat()), strip(before))) {
        if (failure) throw failure;
        return snap;
      }
      signal?.throwIfAborted();
      if (Date.now() > until) throw new DatabaseError('BUSY', 'Another program keeps writing to this database, so no consistent copy could be read. Try again in a moment.');
      await sleep(Math.min(10 * attempt, 200));
    }
  }

  static async load(files, stat, signal) {
    const snap = new Snapshot();
    snap.files = files;
    snap.stat = stat;
    snap.cache = new Map();
    snap.cacheBytes = 0;
    snap.lastMiss = 0;
    snap.ahead = 1;
    snap.overlay = new Map();        // page number -> [file, offset]
    if (stat.db.size === 0) {        // SQLite treats an empty file as an empty database and ignores leftovers
      Object.assign(snap, { empty: true, nPages: 0, encoding: 'utf8', pageSize: 4096, usable: 4096, header: null });
      return snap;
    }
    const journal = stat.journal && await readJournal(files, stat.journal.size, signal);
    const wal = stat.wal && await readWal(files, stat.wal.size, signal);
    if (journal) for (const [n, o] of journal.pages) snap.overlay.set(n, ['journal', o]);
    if (wal) for (const [n, o] of wal.pages) snap.overlay.set(n, ['wal', o]);
    const [file, offset] = snap.overlay.get(1) || ['db', 0];
    const first = await files.read(file, offset, Math.min(4096, file === 'db' ? stat.db.size : (file === 'wal' ? wal : journal).pageSize));
    const h = parseHeader(first);
    snap.header = h;
    snap.pageSize = h.pageSize;
    snap.usable = h.usable;
    snap.encoding = h.encoding;
    if (wal?.frames && wal.pageSize !== h.pageSize) throw corrupt('the write-ahead log beside it uses a different page size.');
    if (journal && journal.pageSize !== h.pageSize) throw corrupt('the rollback journal beside it uses a different page size.');
    snap.wal = wal?.frames ? { frames: wal.frames, pages: wal.pages.size } : null;
    snap.walHead = wal ? wal.head : null;
    snap.journal = journal ? { pages: journal.pages.size } : null;
    const inFile = Math.ceil(stat.db.size / h.pageSize) || 1;
    if (wal?.frames) snap.nPages = wal.nPages;
    else if (journal) snap.nPages = journal.nPages;
    else {
      snap.nPages = h.pages && h.changes === h.versionValidFor ? h.pages : Math.floor(stat.db.size / h.pageSize);
      if (snap.nPages > inFile) {
        throw corrupt(`it should hold ${snap.nPages.toLocaleString('en-US')} pages but ends after ${Math.floor(stat.db.size / h.pageSize).toLocaleString('en-US')}. The file was probably cut short while it was copied or downloaded.`);
      }
    }
    return snap;
  }

  // True while every byte this snapshot may still read is unchanged. New commits appended to the log
  // do not matter; a checkpoint, a new log generation or any write to the main file does.
  async valid() {
    let now;
    try { now = await this.files.stat(); } catch { return false; }
    const was = this.stat;
    if (!isDeepStrictEqual(key(now.db), key(was.db)) || !isDeepStrictEqual(key(now.journal), key(was.journal))) return false;
    if (this.walHead) {
      if (!now.wal || now.wal.id !== was.wal.id) return false;
      return (await this.files.read('wal', 0, 32)).equals(this.walHead);
    }
    return isDeepStrictEqual(key(now.wal), key(was.wal));
  }

  // True when nothing was committed since, so a view of this snapshot is up to date.
  async current() {
    const now = await this.files.stat().catch(() => null);
    return !!now && isDeepStrictEqual(strip(now), strip(this.stat));
  }

  where(pgno) { return this.overlay.get(pgno) || ['db', (pgno - 1) * this.pageSize]; }

  check(pgno) {
    if (!(pgno >= 1 && pgno <= this.nPages)) throw corrupt(`it points to page ${pgno}, but has ${this.nPages.toLocaleString('en-US')} pages.`);
  }

  // One page, through the cache. Pages asked for in order (long values) are read in growing runs.
  async page(pgno) {
    this.check(pgno);
    const hit = this.cache.get(pgno);
    if (hit) {
      this.cache.delete(pgno);
      this.cache.set(pgno, hit);
      return hit;
    }
    this.ahead = pgno === this.lastMiss + 1 ? Math.min(this.ahead * 2, Math.max(1, (RUN_BYTES >> 2) / this.pageSize)) : 1;
    const list = [];
    for (let n = pgno; list.length < this.ahead && n <= this.nPages && !this.cache.has(n); n++) list.push(n);
    this.lastMiss = pgno + list.length - 1;
    const pages = await this.pages(list);
    for (let i = 0; i < list.length; i++) this.keep(list[i], list.length > 1 ? Buffer.from(pages[i]) : pages[i]);
    return pages[0];
  }

  keep(pgno, buf) {
    if (this.cache.has(pgno)) return;
    this.cache.set(pgno, buf);
    this.cacheBytes += buf.length;
    for (const [old, b] of this.cache) {
      if (this.cacheBytes <= CACHE_BYTES) break;
      this.cache.delete(old);
      this.cacheBytes -= b.length;
    }
  }

  // Several pages, not cached. Neighbours on disk are fetched with one read.
  async pages(list) {
    const out = new Array(list.length), jobs = [];
    for (let i = 0; i < list.length;) {
      this.check(list[i]);
      const [file, offset] = this.where(list[i]);
      let n = 1;
      while (i + n < list.length && (n + 1) * this.pageSize <= RUN_BYTES && list[i + n] === list[i] + n) {
        const next = this.where(list[i + n]);
        if (next[0] !== file || next[1] !== offset + n * this.pageSize) break;
        n++;
      }
      jobs.push([i, n, file, offset]);
      i += n;
    }
    let next = 0;
    const work = async () => {
      while (next < jobs.length) {
        const [i, n, file, offset] = jobs[next++];
        this.check(list[i + n - 1]);
        const buf = await this.files.read(file, offset, n * this.pageSize);
        if (buf.length < n * this.pageSize) throw corrupt(`page ${list[i] + Math.floor(buf.length / this.pageSize)} is missing. The file was probably cut short.`);
        for (let k = 0; k < n; k++) out[i + k] = buf.subarray(k * this.pageSize, (k + 1) * this.pageSize);
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, work));
    return out;
  }
}

const key = (s) => s && { id: s.id, size: s.size, time: s.time };
const strip = (s) => ({ db: key(s.db), wal: key(s.wal), journal: key(s.journal) });

module.exports = { Snapshot, DatabaseError, corrupt, parseHeader, walChecksum };
