'use strict';
// Read-only access to a database file and the two files SQLite may keep beside it (-wal and -journal).
// Files are only ever opened with the 'r' flag. Nothing here can create, lock or write a file.

const fs = require('node:fs');

const NAMES = ['db', 'wal', 'journal'];
const PARTS = 240;                   // the file, divided for the strip that shows which parts were read

// Local files. Stat values are BigInt so a change within the same millisecond is still seen.
class LocalFiles {
  static async open(path) {
    // SQLite resolves symbolic links before it adds -wal, so the log lies beside the real file.
    const real = await fs.promises.realpath(path);
    const files = new LocalFiles(real);
    await files.handle('db');
    return files;
  }

  constructor(path) {
    this.paths = { db: path, wal: path + '-wal', journal: path + '-journal' };
    this.handles = {};
    this.bytesRead = 0;
    this.reads = 0;
    this.active = 0;
    this.closed = false;
    this.touched = new Uint8Array(PARTS);
    this.size = 0;
  }

  async handle(which) {
    if (this.closed) throw new Error('The file was closed.');
    return (this.handles[which] ??= fs.promises.open(this.paths[which], 'r'));
  }

  // Identity, size and times of all three files. A missing file is null.
  async stat() {
    const stats = await Promise.all(NAMES.map(async (which) => {
      try {
        const s = await fs.promises.stat(this.paths[which], { bigint: true });
        if (which === 'db' && !s.isFile()) throw new Error('This is not a regular file.');
        return { id: `${s.dev}:${s.ino}`, size: Number(s.size), time: `${s.mtimeNs}:${s.ctimeNs}`, ms: Number(s.mtimeMs) };
      } catch (e) {
        if (e.code === 'ENOENT' && which !== 'db') return null;
        throw e;
      }
    }));
    this.size = stats[0].size;
    return { db: stats[0], wal: stats[1], journal: stats[2], racy: Date.now() - stats[0].ms < 50 };
  }

  // Forget open handles, so a file that was replaced or deleted is opened again by name.
  async refresh() {
    const old = Object.values(this.handles);
    this.handles = {};
    for (const h of old) h.then((fh) => this.retire(fh), () => {});
  }

  retire(fh) {
    if (!this.active) return fh.close().catch(() => {});
    (this.retired ??= []).push(fh);
  }

  // Up to `length` bytes; fewer when the file ends earlier.
  async read(which, offset, length) {
    this.active++;
    try {
      const fh = await this.handle(which);
      const buf = Buffer.allocUnsafeSlow(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await fh.read(buf, got, length - got, offset + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      this.bytesRead += got;
      this.reads++;
      if (which === 'db' && got && this.size) {
        const to = Math.min(PARTS - 1, Math.floor((offset + got - 1) / this.size * PARTS));
        for (let k = Math.floor(offset / this.size * PARTS); k <= to; k++) this.touched[k] = 1;
      }
      return got === length ? buf : buf.subarray(0, got);
    } catch (e) {
      if (e.code === 'ENOENT') { delete this.handles[which]; return Buffer.alloc(0); }
      throw e;
    } finally {
      if (--this.active === 0 && this.retired) {
        for (const fh of this.retired.splice(0)) fh.close().catch(() => {});
      }
    }
  }

  async close() {
    if (this.closed) return;
    const old = Object.values(this.handles);
    this.handles = {};
    this.closed = true;
    for (const h of old) h.then((fh) => this.retire(fh), () => {});
  }
}

// Files already in memory: remote file systems that offer no partial reads, and tests.
class MemoryFiles {
  constructor({ db, wal, journal }) {
    this.data = { db, wal, journal };
    this.bytesRead = db.length + (wal?.length || 0) + (journal?.length || 0);
    this.reads = 1;
    this.size = db.length;
    this.touched = new Uint8Array(PARTS).fill(1);
  }
  async stat() {
    const one = (b) => (b ? { id: 'memory', size: b.length, time: '0', ms: 0 } : null);
    return { db: one(this.data.db), wal: one(this.data.wal), journal: one(this.data.journal), racy: false };
  }
  async refresh() {}
  async read(which, offset, length) {
    return this.data[which] ? this.data[which].subarray(offset, offset + length) : Buffer.alloc(0);
  }
  async close() {}
}

module.exports = { LocalFiles, MemoryFiles };
