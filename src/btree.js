'use strict';
// Table and index b-trees: finding, walking and counting entries, and reading what an entry holds.
// Every number read from the file is checked before use, so a damaged file gives a message, never a
// wrong row or an endless loop.

const { corrupt } = require('./pager');
const { varint, varint64, serialSize, value } = require('./record');

const MAX_DEPTH = 20;
const AHEAD_BYTES = 2 * 1024 * 1024;

// A parsed page header. `leaf` pages hold entries; others hold children (and in an index, entries too).
class Node {
  constructor(snap, pgno, buf, index) {
    this.pgno = pgno;
    this.buf = buf;
    this.index = index;
    const at = this.at = pgno === 1 ? 100 : 0;
    const type = buf[at];
    this.leaf = type === (index ? 10 : 13);
    if (!this.leaf && type !== (index ? 2 : 5)) throw corrupt(`page ${pgno} is not the kind of page expected there.`);
    this.n = buf.readUInt16BE(at + 3);
    this.cells = at + (this.leaf ? 8 : 12);
    this.usable = snap.usable;
    if (this.cells + this.n * 2 > this.usable) throw corrupt(`page ${pgno} claims more entries than fit in it.`);
    if (!this.leaf) this.right = buf.readUInt32BE(at + 8);
  }
  cell(i) {
    const p = this.buf.readUInt16BE(this.cells + i * 2);
    if (p < this.cells + this.n * 2 || p + (this.leaf ? 2 : 4) > this.usable) throw corrupt(`an entry on page ${this.pgno} points outside the page.`);
    return p;
  }
  child(i) { return i === this.n ? this.right : this.buf.readUInt32BE(this.cell(i)); }
  // Row id of a leaf entry, or the largest row id under child i.
  rowid(i) {
    const p = this.cell(i);
    if (!this.leaf) return varint64(this.buf, p + 4);
    varint(this.buf, p);
    return varint64(this.buf, varint.end);
  }
  entry(snap, i) {
    let p = this.cell(i);
    if (!this.leaf) p += 4;
    const size = varint(this.buf, p);
    p = varint.end;
    let rowid = null;
    if (!this.index) { rowid = varint64(this.buf, p); p = varint.end; }
    const u = this.usable;
    const max = this.index ? Math.floor((u - 12) * 64 / 255) - 23 : u - 35;
    let local = size;
    if (size > max) {
      const min = Math.floor((u - 12) * 32 / 255) - 23;
      const k = min + (size - min) % (u - 4);
      local = k <= max ? k : min;
    }
    if (p + local + (local < size ? 4 : 0) > u) throw corrupt(`an entry on page ${this.pgno} runs past the end of the page.`);
    if (size > snap.nPages * u) throw corrupt(`an entry on page ${this.pgno} is larger than the file.`);
    return new Entry(snap, this, i, rowid, size, p, local);
  }
}

// One entry's payload. The first bytes lie on the page; the rest, if any, in a chain of overflow pages.
class Entry {
  constructor(snap, node, i, rowid, size, at, local) {
    this.snap = snap;
    this.pgno = node.pgno;
    this.i = i;
    this.rowid = rowid;
    this.size = size;
    this.buf = node.buf;
    this.at = at;
    this.local = local;
    this.chain = null;
  }

  // Bytes [from, from + length) of the payload.
  async read(from, length) {
    if (from + length <= this.local) return this.buf.subarray(this.at + from, this.at + from + length);
    const out = Buffer.allocUnsafeSlow(length);
    let done = 0;
    if (from < this.local) done = this.buf.copy(out, 0, this.at + from, this.at + this.local);
    const each = this.snap.usable - 4;
    this.chain ??= [this.buf.readUInt32BE(this.at + this.local)];
    while (done < length) {
      const pos = from + done - this.local, k = Math.floor(pos / each);
      let page;
      while (this.chain.length <= k) await this.follow(this.chain.length - 1);
      page = await this.follow(k);
      const skip = pos % each;
      done += page.copy(out, done, 4 + skip, 4 + Math.min(each, skip + length - done));
    }
    return out;
  }

  async follow(k) {
    const page = await this.snap.page(this.chain[k]);
    if (this.chain.length === k + 1) {
      const next = page.readUInt32BE(0);
      const more = this.size - this.local > (k + 1) * (this.snap.usable - 4);
      if (more) {
        if (!next) throw corrupt(`a long value that starts on page ${this.pgno} ends too early.`);
        this.chain.push(next);
      }
    }
    return page;
  }

  // Value types and positions of all fields: { types: [...], offsets: [...] }.
  parse(head) {
    const size = varint(head, 0);
    const types = [], offsets = [];
    let at = varint.end, data = size;
    while (at < size) {
      const type = varint(head, at);
      at = varint.end;
      types.push(type);
      offsets.push(data);
      data += serialSize(type);
    }
    if (at !== size || data > this.size) throw corrupt(`a record on page ${this.pgno} has an impossible layout.`);
    return { types, offsets };
  }

  // The layout when it lies on the page itself, else undefined. Never waits.
  layoutSync() {
    if (this.layout_) return this.layout_;
    if (!this.size) throw corrupt(`a record on page ${this.pgno} is empty.`);
    const head = this.buf.subarray(this.at, this.at + this.local);
    if (this.local < this.size && this.local < 9) return undefined;
    if (varint(head, 0) > this.size) throw corrupt(`a record on page ${this.pgno} has an impossible layout.`);
    if (varint(head, 0) > this.local) return undefined;
    return (this.layout_ = this.parse(head));
  }

  async layout() {
    const fast = this.layoutSync();
    if (fast) return fast;
    const first = await this.read(0, Math.min(9, this.size));
    return (this.layout_ = this.parse(await this.read(0, varint(first, 0))));
  }

  // Field f, at most `limit` bytes of it. undefined when the record has no such field.
  async field(f, limit = Infinity) {
    const { types, offsets } = await this.layout();
    if (f >= types.length) return undefined;
    const have = types[f] < 12 ? serialSize(types[f]) : Math.min(limit, serialSize(types[f]));
    return value(types[f], await this.read(offsets[f], have), 0, have, this.snap.encoding);
  }
}

// A position in a tree. Moves in key order; in an index, entries on inner pages are visited too.
class Cursor {
  constructor(snap, root, index, scan = false) {
    this.snap = snap;
    this.root = root;
    this.index = index;
    this.scan = scan;        // reading most of the tree: fetch neighbours ahead, leave the cache alone
    this.stack = [];
    this.onInner = false;    // index only: the current entry is entry i of the top (inner) page
    this.visited = 0;
  }

  async push(pgno) {
    if (this.stack.length >= MAX_DEPTH || this.stack.some((f) => f.node.pgno === pgno)) throw corrupt(`page ${pgno} is part of a loop.`);
    if (++this.visited > this.snap.nPages * 2 + 64 && this.scan) throw corrupt('its pages form a loop.');
    const top = this.stack[this.stack.length - 1];
    const buf = this.scan && top ? await this.take(top, pgno) : await this.snap.page(pgno);
    this.stack.push({ node: new Node(this.snap, pgno, buf, this.index), i: 0 });
  }

  // Scans ask for children in order. Keep one batch in hand and the next on its way.
  async take(frame, pgno) {
    const batch = Math.max(2, Math.floor(AHEAD_BYTES / this.snap.pageSize));
    const load = (from) => {
      if (from > frame.node.n) return null;
      const list = [];
      for (let k = from; k <= frame.node.n && list.length < batch; k++) list.push(frame.node.child(k));
      const pages = this.snap.pages(list);
      pages.catch(() => {});
      return { from, list, pages };
    };
    if (!frame.now || frame.i < frame.now.from || frame.i >= frame.now.from + frame.now.list.length) {
      frame.now = frame.soon?.from === frame.i ? frame.soon : load(frame.i);
      // Read ahead only once the caller has shown it wants more than the start.
      frame.soon = null;
    }
    if (!frame.soon && this.visited > 4) frame.soon = load(frame.now.from + frame.now.list.length);
    const k = frame.i - frame.now.from;
    if (frame.now.list[k] !== pgno) throw corrupt(`page ${frame.node.pgno} changed while it was read.`);
    return (await frame.now.pages)[k];
  }

  get top() { return this.stack[this.stack.length - 1]; }
  get valid() { return this.stack.length > 0; }
  get entry() { return this.top.node.entry(this.snap, this.top.i); }
  get rowid() { return this.top.node.rowid(this.top.i); }

  // Roughly how far through the tree this is, 0 to 1.
  get progress() {
    let p = 0, share = 1;
    for (const { node, i } of this.stack) {
      const n = node.leaf ? Math.max(1, node.n) : node.n + 1;
      p += share * i / n;
      share /= n;
    }
    return this.stack.length ? p : 1;
  }

  async down(last) {
    for (;;) {
      const f = this.top;
      if (f.node.leaf) { f.i = last ? f.node.n - 1 : 0; return; }
      if (last === true) f.i = f.node.n;
      await this.push(f.node.child(f.i));
    }
  }

  async first() {
    this.stack = []; this.onInner = false; this.visited = 0;
    await this.push(this.root);
    await this.down(false);
    if (!this.top.node.n) await this.climb();
    return this.valid;
  }

  async last() {
    this.stack = []; this.onInner = false; this.visited = 0;
    await this.push(this.root);
    await this.down(true);
    if (!this.top.node.n) await this.climbBack();
    return this.valid;
  }

  // Moves within the page. false: the page is finished and next() must be awaited.
  nextSync() {
    const f = this.stack[this.stack.length - 1];
    if (this.onInner || f.i + 1 >= f.node.n) return false;
    f.i++;
    return true;
  }

  async next() {
    if (this.nextSync()) return true;
    if (this.onInner) {
      this.onInner = false;
      this.top.i++;
      await this.push(this.top.node.child(this.top.i));
      await this.down(false);
      if (this.top.node.n) return true;
    }
    await this.climb();
    return this.valid;
  }

  // The current leaf is used up: go to the next entry above or to the right.
  async climb() {
    while (this.stack.pop() && this.stack.length) {
      const f = this.top;
      if (f.i >= f.node.n) continue;
      if (this.index) { this.onInner = true; return; }
      f.i++;
      await this.push(f.node.child(f.i));
      await this.down(false);
      if (this.top.node.n) return;
    }
  }

  async prev() {
    if (!this.onInner && this.top.i > 0) { this.top.i--; return true; }
    if (this.onInner) {
      this.onInner = false;
      await this.push(this.top.node.child(this.top.i));
      await this.down(true);
      if (this.top.node.n) return true;
    }
    await this.climbBack();
    return this.valid;
  }

  async climbBack() {
    while (this.stack.pop() && this.stack.length) {
      const f = this.top;
      if (f.i <= 0) continue;
      f.i--;
      if (this.index) { this.onInner = true; return; }
      await this.push(f.node.child(f.i));
      await this.down(true);
      if (this.top.node.n) return;
    }
  }

  // First row whose id is at least `rowid`.
  async seekRowid(rowid) {
    this.stack = []; this.onInner = false; this.visited = 0;
    await this.push(this.root);
    for (;;) {
      const f = this.top;
      let lo = 0, hi = f.node.n;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (f.node.rowid(mid) < rowid) lo = mid + 1; else hi = mid;
      }
      f.i = lo;
      if (f.node.leaf) break;
      await this.push(f.node.child(lo));
    }
    if (this.top.i >= this.top.node.n) await this.climb();
    return this.valid;
  }

  // Entry number n (from 0), using the counts made by countTree.
  async seekNumber(n, counts) {
    this.stack = []; this.onInner = false; this.visited = 0;
    await this.push(this.root);
    for (;;) {
      const f = this.top;
      if (f.node.leaf) {
        if (n >= f.node.n) { this.stack = []; return false; }
        f.i = n;
        return true;
      }
      const upTo = counts.inner.get(f.node.pgno);   // entries before the end of child i, inner entries included
      let lo = 0, hi = f.node.n;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (upTo[mid] <= n) lo = mid + 1; else hi = mid; }
      f.i = lo;
      const before = lo ? upTo[lo - 1] : 0;
      n -= before;
      if (this.index && lo < f.node.n && n === upTo[lo] - before - 1) { this.onInner = true; return true; }
      await this.push(f.node.child(lo));
    }
  }
}

// Exact number of entries, read from the headers of all pages of the tree. With `maxPages`, gives up
// (returns null) as soon as it is clear that more pages would be needed.
async function countTree(snap, root, index, { maxPages = Infinity, signal, onProgress } = {}) {
  const inner = new Map();
  const seen = new Set();
  let used = 1;
  const batch = Math.max(1, Math.floor(AHEAD_BYTES / snap.pageSize));
  const visit = async (node, depth, base, share) => {
    if (depth > MAX_DEPTH || seen.has(node.pgno)) throw corrupt(`page ${node.pgno} is part of a loop.`);
    if (node.leaf) return node.n;
    seen.add(node.pgno);
    const kids = node.n + 1;
    used += kids;
    if (used > maxPages) return null;
    // Asked to count only what is small: three levels are never small, so do not read even the middle one.
    if (depth === 1 && maxPages !== Infinity && !new Node(snap, node.child(0), await snap.page(node.child(0)), index).leaf) return null;
    if (used > snap.nPages + 1) throw corrupt('its pages form a loop.');
    const upTo = new Float64Array(kids);
    let total = 0, ahead = null;
    const load = (from) => {
      const list = [];
      for (let k = from; k < kids && list.length < batch; k++) list.push(node.child(k));
      const pages = snap.pages(list);
      pages.catch(() => {});
      return { list, pages };
    };
    for (let from = 0; from < kids; from += batch) {
      signal?.throwIfAborted();
      const { list, pages } = ahead || load(from);
      ahead = from + batch < kids ? load(from + batch) : null;
      const bufs = await pages;
      for (let k = 0; k < list.length; k++) {
        const i = from + k;
        const got = await visit(new Node(snap, list[k], bufs[k], index), depth + 1, base + share * i / kids, share / kids);
        if (got === null) return null;
        total += got + (index && i < node.n ? 1 : 0);
        upTo[i] = total;
      }
      onProgress?.(base + share * Math.min(kids, from + batch) / kids);
    }
    inner.set(node.pgno, upTo);
    return total;
  };
  const total = await visit(new Node(snap, root, await snap.page(root), index), 1, 0, 1);
  return total === null ? null : { total, inner };
}

module.exports = { Node, Cursor, countTree };
