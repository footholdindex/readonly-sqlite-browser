'use strict';
// Tables, rows, filters and sorting on top of the page reader.

const { isDeepStrictEqual } = require('node:util');
const { Snapshot, DatabaseError, corrupt } = require('./pager');
const { Node, Cursor, countTree } = require('./btree');
const { Part, serialSize, value, encode, sqliteUtf8 } = require('./record');
const { parseTable, parseIndex, constant, toNumber, lower } = require('./ddl');
const { realToText } = require('./format');

const SCHEMA_SQL = 'CREATE TABLE sqlite_schema(type text, name text, tbl_name text, rootpage integer, sql text)';
const SORT_WINDOW = 20000;           // sorted rows kept per pass over the table
const SORT_BYTES = 96 * 1024 * 1024;
const KEY_BYTES = 64 * 1024;         // longer values are compared by this much of their start
const YIELD_MS = 12;
const ANY = -1, ROWID = -2;          // column numbers with a meaning of their own in filters and sorting

// Marks a value this reader does not have: a virtual column, or a default it cannot work out.
class Missing { constructor(reason) { this.reason = reason; } }

const breathe = () => new Promise((r) => setImmediate(r));

// Growing list of row places: page, entry on that page, row number.
class Places {
  constructor() { this.length = 0; this.data = new Float64Array(3 * 1024); }
  push(pgno, i, n) {
    if (this.length * 3 === this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data.set([pgno, i, n], this.length++ * 3);
  }
  at(k) { const o = k * 3; return { pgno: this.data[o], i: this.data[o + 1], n: this.data[o + 2] }; }
}

class Database {
  // `files` is a LocalFiles or MemoryFiles.
  constructor(files) {
    this.files = files;
    this.snap = null;
    this.generation = 0;
  }

  // Runs `work` on a consistent picture of the file. If another program changed the file meanwhile,
  // the result is thrown away and the work is done again on the new picture.
  async read(work, signal) {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let view;
      try { view = await this.view(signal); } catch (e) { if (attempt >= 8 || e.code !== 'CORRUPT' || await this.quiet()) throw e; continue; }
      let result, failure;
      try { result = await work(view); } catch (e) { failure = e; }
      if (signal?.aborted) throw signal.reason;
      if (await view.snap.valid()) {
        if (failure) throw failure;
        return result;
      }
      if (this.current === view) this.current = null;
      if (attempt >= 8 || (attempt >= 1 && Date.now() - started > 6000)) throw new DatabaseError('BUSY', 'Another program keeps writing to this database. Try again in a moment.');
    }
  }

  // The newest picture. `fresh` also picks up commits that were only appended to the log.
  async view(signal, fresh = false, until = Date.now() + 4000) {
    if (this.opening) return this.opening;
    signal?.throwIfAborted();
    if (this.current && await (fresh ? this.current.snap.current() : this.current.snap.valid())) return this.current;
    return (this.opening ??= (async () => {
      try {
        const snap = await Snapshot.open(this.files, undefined, until);
        const view = new View(snap, ++this.generation);
        await view.loadSchema();
        if (!await snap.valid()) { this.opening = null; return this.view(undefined, false, until); }
        return (this.current = view);
      } finally { this.opening = null; }
    })());
  }

  // False when the file changed within the last moments, so an odd state may be a write in progress.
  async quiet() {
    const a = await this.files.stat();
    await new Promise((r) => setTimeout(r, 60));
    return !a.racy && isDeepStrictEqual(a, await this.files.stat());
  }

  close() { return this.files.close(); }
}

// One picture of the database: its schema and everything read from it. Never outlives a change.
class View {
  constructor(snap, generation) {
    this.snap = snap;
    this.generation = generation;
    this.tables = [];
    this.indexes = [];
    this.triggers = [];
    this.owners = new Map();         // per open editor: its page marks and its filter or sort
  }

  async loadSchema() {
    const { snap } = this;
    if (snap.empty) return;
    const schema = this.define({ type: 'table', name: 'sqlite_schema', tbl: 'sqlite_schema', root: 1, sql: SCHEMA_SQL, internal: true });
    const cursor = new Cursor(snap, 1, false);
    for (let ok = await cursor.first(); ok; ok = await cursor.next()) {
      const e = cursor.entry;
      const f = [];
      for (let i = 0; i < 5; i++) f.push(await e.field(i));
      const [type, name, tbl, root] = f.map((v) => (v instanceof Part ? v.text : v));
      const item = { type, name: String(name ?? ''), tbl: String(tbl ?? ''), root: Number(root || 0), sql: typeof f[4] === 'string' ? f[4] : f[4] instanceof Part ? f[4].text : null };
      if (type === 'table') this.tables.push(this.define(item));
      else if (type === 'view') this.tables.push({ ...item, kind: 'view', columns: [], indexes: [] });
      else if (type === 'index') this.indexes.push(item);
      else if (type === 'trigger') this.triggers.push(item);
    }
    // The tables a module such as FTS5 keeps its data in are listed apart from the program's own.
    const modules = this.tables.filter((t) => t.kind === 'virtual').map((t) => lower(t.name) + '_');
    for (const t of this.tables) if (t.kind === 'table' && modules.some((m) => lower(t.name).startsWith(m))) t.internal = true;
    this.tables.push(schema);
    const byName = new Map(this.tables.map((t) => [lower(t.name), t]));
    for (const ix of this.indexes) {
      try { if (ix.sql) ix.def = parseIndex(ix.sql); } catch { /* listed, but not used */ }
      byName.get(lower(ix.tbl))?.indexes.push(ix);
    }
  }

  define(item) {
    const t = { ...item, kind: 'table', columns: [], indexes: [], internal: item.internal || /^sqlite_/i.test(item.name) };
    if (/^\s*CREATE\s+VIRTUAL\b/i.test(item.sql || '') || !t.root) {
      t.kind = 'virtual';
      t.module = /\bUSING\s+["'`[]?(\w+)/i.exec(item.sql || '')?.[1] || null;
      return t;
    }
    try {
      Object.assign(t, parseTable(item.sql || ''));
      const taken = new Set(t.columns.map((c) => lower(c.name)));
      if (!t.withoutRowid && t.alias < 0) t.rowidName = ['rowid', '_rowid_', 'oid'].find((n) => !taken.has(n)) || null;
      for (const c of t.columns) if (c.dflt) c.value = constant(c.dflt, c.affinity);
    } catch (e) {
      // Show stored fields as they are rather than guess at the columns.
      t.problem = `The definition of this table could not be read (${e.message}). Its stored fields are shown without column names or conversions.`;
      t.raw = true;
      t.columns = [];
    }
    return t;
  }

  owner(id) {
    let o = this.owners.get(id);
    if (!o) this.owners.set(id, o = { marks: new Map(), session: null, sessionId: null });
    return o;
  }

  table(name) {
    const t = this.tables.find((x) => x.name === name);
    if (!t) throw new DatabaseError('GONE', `There is no table named "${name}" any more.`);
    return t;
  }

  // A table that can be read row by row, its kind of tree checked.
  async readable(name) {
    const t = this.table(name);
    if (t.kind === 'view') throw new DatabaseError('VIEW', 'A view is a saved query. This viewer reads tables directly and does not run SQL, so it cannot show the view\'s rows.');
    if (t.kind === 'virtual') throw new DatabaseError('VIRTUAL', `This is a virtual table${t.module ? ` (${t.module})` : ''}. Its rows are produced by an SQLite module, not stored as a table. The tables the module keeps its data in are listed and can be opened.`);
    if (t.raw && !t.columns.length) {
      const buf = await this.snap.page(t.root);
      const type = buf[t.root === 1 ? 100 : 0];
      t.withoutRowid = type === 2 || type === 10;
      const c = new Cursor(this.snap, t.root, t.withoutRowid);
      const n = await c.first() ? (await c.entry.layout()).types.length : 0;
      t.columns = Array.from({ length: n }, (_, i) => ({ name: `field ${i + 1}`, type: '', affinity: 'BLOB', field: i, pk: 0 }));
      if (!t.withoutRowid) t.rowidName = 'rowid';
    }
    return t;
  }

  cursor(t, scan) { return new Cursor(this.snap, t.root, !!t.withoutRowid, scan); }

  // Value of column c in an entry; `limit` bounds the bytes read of a long value.
  async cell(t, c, entry, limit) {
    if (c === ROWID) return entry.rowid;
    const col = t.columns[c];
    if (col.alias) return entry.rowid;
    if (col.field < 0) return new Missing('virtual');
    return finish(col, await entry.field(col.field, limit));
  }

  // Same, without waiting. undefined: the value lies on another page, use cell().
  cellSync(t, c, entry, layout) {
    if (c === ROWID) return entry.rowid;
    const col = t.columns[c];
    if (col.alias) return entry.rowid;
    if (col.field < 0) return new Missing('virtual');
    if (col.field >= layout.types.length) return finish(col, undefined);
    const type = layout.types[col.field], at = layout.offsets[col.field], size = serialSize(type);
    if (at + size > entry.local) return undefined;
    return finish(col, value(type, entry.buf, entry.at + at, size, this.snap.encoding));
  }

  async entryAt(t, pgno, i) {
    return new Node(this.snap, pgno, await this.snap.page(pgno), !!t.withoutRowid).entry(this.snap, i);
  }

  async count(name, options) {
    const t = await this.readable(name);
    if (t.counts) return t.counts.total;
    const counts = await countTree(this.snap, t.root, !!t.withoutRowid, options);
    if (!counts) return null;
    t.counts = counts;
    return counts.total;
  }

  // --- Plain paging: rows in stored order ---------------------------------------------------------
  // at: { first } | { last } | { number: n } | { rowid: id } | { after: true } | { before: true }
  // `after` and `before` continue from the page this owner was given last.
  async page(name, at, size, ownerId = '') {
    const t = await this.readable(name);
    const owner = this.owner(ownerId);
    const c = this.cursor(t);
    const save = () => ({ stack: c.stack.map((f) => ({ node: f.node, i: f.i })), onInner: c.onInner });
    const back = !!(at.last || at.before);
    let n = null;                    // number (from 0) of the page's first row, when known
    let ok, mark;
    if (at.last) ok = await c.last();
    else if (at.after || at.before) {
      mark = owner.marks.get(at.after ? 'tail' : 'head');
      if (!mark || mark.table !== name) throw new DatabaseError('STALE', 'The database changed.');
      Object.assign(c, { stack: mark.stack.map((f) => ({ ...f })), onInner: mark.onInner });
      ok = await (at.after ? c.next() : c.prev());
      if (at.after && mark.n !== null) n = mark.n + 1;
    } else if (at.rowid !== undefined) {
      if (t.withoutRowid) throw new DatabaseError('NOROWID', 'This table has no row ids.');
      ok = await c.seekRowid(at.rowid);
      if (!ok) return this.page(name, { last: true }, size, ownerId);
    } else if (at.number > 0) {
      if (!t.counts) throw new DatabaseError('UNCOUNTED', 'The rows are not counted yet.');
      ok = await c.seekNumber(at.number, t.counts);
      if (!ok) return this.page(name, { last: true }, size, ownerId);
      n = at.number;
    } else { ok = await c.first(); n = 0; }

    const rows = [];
    let head = null, tail = null, more = false, error = null;
    if (ok) head = save();
    while (ok) {
      try {
        const e = c.entry;
        await e.layout();
        rows.push(e);
        tail = save();
        ok = await (back ? c.prev() : c.next());
      } catch (e) {
        // Show what could be read before the damaged spot, and say where it stopped.
        if (e.code !== 'CORRUPT' || !rows.length) throw e;
        error = e.message;
        break;
      }
      if (rows.length === size) { more = ok; break; }
    }
    let before, after = more;
    if (back) {
      rows.reverse();
      [head, tail] = [tail, head];
      if (at.before && !more && !error && rows.length < size) return this.page(name, { first: true }, size, ownerId);
      before = more; after = !at.last;
      if (!more && !error) n = 0;
      else if (at.last) n = t.counts && !error ? t.counts.total - rows.length : null;
      else n = mark.n === null ? null : mark.n - rows.length;
    } else if (at.rowid !== undefined) {
      const p = this.cursor(t);
      Object.assign(p, { stack: head.stack.map((f) => ({ ...f })), onInner: head.onInner });
      before = await p.prev();
      if (!before) n = 0;
    } else before = n === null || n > 0;
    owner.marks.clear();
    if (head) {
      owner.marks.set('head', { ...head, table: name, n });
      owner.marks.set('tail', { ...tail, table: name, n: n === null ? null : n + rows.length - 1 });
    }
    return { table: t, entries: rows, numbers: rows.map((_, i) => (n === null ? null : n + i)), before, after, total: t.counts?.total ?? null, error };
  }

  // --- Filter and sort ----------------------------------------------------------------------------
  // query: { filter?: { column: index | -1 (any), op, value }, sort?: { column, desc } }
  session(name, query, ownerId = '') {
    const owner = this.owner(ownerId);
    const id = JSON.stringify([name, query]);
    if (owner.sessionId !== id) Object.assign(owner, { sessionId: id, session: new Session(this, name, query) });
    return owner.session;
  }
}

function finish(col, v) {
  if (v === undefined && col.generated) return new Missing('virtual');   // never happens in a sound file
  if (v === undefined) return col.dflt ? (col.value === undefined ? new Missing('default') : col.value) : null;
  // A REAL column may store whole numbers as integers to save space.
  if (col.affinity === 'REAL' && typeof v === 'bigint') return Number(v);
  return v;
}

const foldTable = Buffer.from(Array.from({ length: 256 }, (_, i) => (i >= 65 && i <= 90 ? i + 32 : i)));
function fold(buf) { const out = Buffer.from(buf); for (let i = 0; i < out.length; i++) out[i] = foldTable[out[i]]; return out; }
const foldText = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

// Orders two sort keys the way SQLite orders values: NULL, numbers, text, blobs.
function compareKeys(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === 0) return 0;
  if (a.rank === 1) return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  return Buffer.compare(a.v, b.v);
}

function sortKey(v, collate, encoding) {
  if (v === null || v instanceof Missing) return { rank: 0, v: null };
  if (typeof v === 'bigint' || typeof v === 'number') return { rank: 1, v };
  if (Buffer.isBuffer(v)) return { rank: 3, v };
  if (v instanceof Part && v.kind === 'blob') return { rank: 3, v: v.bytes, cut: true };
  let bytes = typeof v === 'string' ? encode(v, encoding) : v.bytes;
  if (collate === 'NOCASE' || collate === 'RTRIM') {
    if (encoding !== 'utf8') bytes = v instanceof Part ? sqliteUtf8(v.bytes, encoding) : Buffer.from(v, 'utf8');
    if (collate === 'NOCASE') bytes = nocase(bytes);
    else { let n = bytes.length; while (n && bytes[n - 1] === 32) n--; bytes = bytes.subarray(0, n); }
  }
  return { rank: 2, v: bytes, cut: v instanceof Part && v.cut };
}

// NOCASE compares up to a zero byte and then, if equal so far, by length.
function nocase(bytes) {
  const f = fold(bytes);
  const z = f.indexOf(0);
  if (z < 0) return f;
  const out = Buffer.alloc(z + 5);
  f.copy(out, 0, 0, z);
  out.writeUInt32BE(bytes.length, z + 1);
  return out;
}

// Builds the test for one filter. See README "Filter" for the rules it follows.
function makeTest({ op, value: want }) {
  const isText = (v) => typeof v === 'string' || (v instanceof Part && v.kind === 'text');
  const asText = (v) => (typeof v === 'string' ? v : v.text);
  if (op === 'null') return (v) => v === null;
  if (op === 'notnull') return (v) => v !== null && !(v instanceof Missing);
  if (op === 'contains' || op === 'lacks') {
    const w = foldText(want);
    const has = (v) => {
      if (isText(v)) return foldText(asText(v)).includes(w);
      if (typeof v === 'bigint') return String(v).includes(w);
      if (typeof v === 'number') return foldText(realToText(v)).includes(w);
      return false;
    };
    return op === 'contains' ? has : (v) => !(v instanceof Missing) && v !== null && !has(v);
  }
  const num = toNumber(want);
  const bytes = Buffer.from(want, 'utf8');
  // -1, 0, 1, or undefined when the two cannot be compared.
  const compare = (v) => {
    if (typeof v === 'bigint' || typeof v === 'number') return num === null ? undefined : v < num ? -1 : v > num ? 1 : 0;
    if (isText(v)) return Buffer.compare(v instanceof Part && v.encoding === 'utf8' ? v.bytes : Buffer.from(asText(v), 'utf8'), bytes);
    return undefined;
  };
  switch (op) {
    case '=': return (v) => compare(v) === 0;
    case '!=': return (v) => v !== null && !(v instanceof Missing) && compare(v) !== 0;
    case '<': return (v) => compare(v) < 0;
    case '<=': return (v) => compare(v) <= 0;
    case '>': return (v) => compare(v) > 0;
    case '>=': return (v) => compare(v) >= 0;
    default: throw new Error(`unknown filter ${op}`);
  }
}

// A filtered or sorted view of one table. Remembers the place of every row found so far and reads on
// only when more are asked for.
class Session {
  constructor(view, name, { filter, sort }) {
    this.view = view;
    this.name = name;
    this.filter = filter || null;
    this.sort = sort || null;
    this.test = filter ? makeTest(filter) : null;
    this.places = new Places();
    this.done = false;
    this.total = null;               // rows that match, once known
    this.scanned = 0;
    this.notes = new Set();
    this.bytesAt = view.snap.files.bytesRead;
    this.progress = 0;
  }

  // Makes sure `count` places are known (or that there are no more).
  async need(count, signal, onProgress) {
    const run = (this.running || Promise.resolve()).catch(() => {}).then(async () => {
      if (this.places.length >= count || this.done) return;
      this.table ??= await this.view.readable(this.name);
      if (this.sort) {
        const ix = !this.filter && this.sortIndex();
        if (ix) await this.byIndex(ix, count, signal);
        else while (this.places.length < count && !this.done) await this.sortPass(signal, onProgress);
      } else await this.filterOn(count, signal, onProgress);
    });
    this.running = run;
    return run;
  }

  columns() {
    const { filter, table } = this;
    if (!filter) return [];
    if (filter.column !== ANY) return [filter.column];
    return table.columns.map((_, i) => i);
  }

  // Walks the table from where the last walk stopped.
  async walk(cursor, state, signal, onProgress, each) {
    const { view, table: t, test } = this;
    const cols = this.columns();
    // "Any column" with a negative test means: no column has it.
    const negative = this.filter && this.filter.column === ANY && (this.filter.op === '!=' || this.filter.op === 'lacks');
    if (cols.some((c) => t.columns[c]?.field < 0)) this.notes.add('virtual');
    let last = Date.now();
    const positive = negative ? makeTest({ op: this.filter.op === '!=' ? '=' : 'contains', value: this.filter.value }) : test;
    while (state.ok) {
      const entry = cursor.entry;
      let hit = true;
      if (test) {
        const layout = entry.layoutSync() || await entry.layout();
        hit = false;
        for (const c of cols) {
          let v = view.cellSync(t, c, entry, layout);
          if (v === undefined) v = await view.cell(t, c, entry);
          if (v instanceof Missing) { if (v.reason === 'default') this.notes.add('default'); continue; }
          if (positive(v)) { hit = true; break; }
        }
        if (negative) hit = !hit;
      }
      const n = state.n++;
      this.scanned = Math.max(this.scanned, state.n);
      const keep = hit ? await each(entry, n, state) : true;
      state.ok = cursor.nextSync() || await cursor.next();
      if (keep === false) return;
      if ((n & 63) === 0) {
        const now = Date.now();
        if (now - last > YIELD_MS) {
          await breathe();
          signal?.throwIfAborted();
          this.progress = cursor.progress;
          onProgress?.(this);
          last = Date.now();
        }
      }
    }
  }

  async filterOn(count, signal, onProgress) {
    if (!this.state && this.filter.op === '=' && (this.filter.column === ROWID || this.table.columns[this.filter.column]?.alias)) {
      // A row id leads straight to its row.
      const id = toNumber(this.filter.value);
      const c = this.view.cursor(this.table);
      if ((typeof id === 'bigint' || Number.isInteger(id)) && await c.seekRowid(BigInt(id)) && c.rowid === BigInt(id)) this.places.push(c.top.node.pgno, c.top.i, NaN);
      this.via = 'row id';
      this.done = true;
      this.total = this.places.length;
      return;
    }
    if (!this.state) {
      this.cursor = this.view.cursor(this.table, true);
      this.state = { ok: await this.cursor.first(), n: 0 };
    }
    try {
      await this.walk(this.cursor, this.state, signal, onProgress, (entry, n) => {
        this.places.push(entry.pgno, entry.i, n);
        return this.places.length < count;
      });
    } catch (e) {
      // After a stop the walk goes on from the row it reached. After damage it cannot.
      if (e.code !== 'CORRUPT') throw e;
      this.error = e.message;
      this.done = true;
      return;
    }
    if (!this.state.ok) { this.done = true; this.total = this.places.length; this.progress = 1; }
  }

  collation() {
    const c = this.table.columns[this.sort.column];
    if (!c) return 'BINARY';
    const name = (c.collate || 'BINARY').toUpperCase();
    if (name !== 'BINARY' && name !== 'NOCASE' && name !== 'RTRIM') { this.notes.add('collation:' + c.collate); return 'BINARY'; }
    return name;
  }

  // One pass over the table keeps the next SORT_WINDOW rows in order; memory stays bounded whatever
  // the size of the table. Ties are in stored order, and descending is the exact reverse of ascending.
  async sortPass(signal, onProgress) {
    const { view, table: t, sort } = this;
    const collate = this.collation(), encoding = view.snap.encoding;
    const sign = sort.desc ? -1 : 1;
    const order = (a, b) => sign * (compareKeys(a, b) || a.n - b.n);
    if (t.columns[sort.column]?.field < 0) throw new DatabaseError('VIRTUALCOLUMN', 'This column is computed when a query runs and is not stored in the file, so it cannot be sorted here.');
    let kept = [], bytes = 0, limit = SORT_WINDOW, worst = null, matched = 0;
    const after = this.tailKey || null;
    const size = (k) => (Buffer.isBuffer(k.v) ? k.v.length : 0);
    const trim = () => {
      kept.sort(order);
      if (bytes > SORT_BYTES) limit = Math.max(500, Math.min(limit, Math.floor(kept.length / 4)));
      if (kept.length > limit) { kept.length = limit; worst = kept[limit - 1]; }
      bytes = kept.reduce((s, k) => s + size(k), 0);
    };
    const cursor = view.cursor(t, true);
    const state = { ok: await cursor.first(), n: 0 };
    await this.walk(cursor, state, signal, onProgress, async (entry, n) => {
      matched++;
      const layout = entry.layoutSync() || await entry.layout();
      let v = view.cellSync(t, sort.column, entry, layout);
      if (v === undefined) v = await view.cell(t, sort.column, entry, KEY_BYTES);
      if (v instanceof Missing) this.notes.add('default');
      const k = sortKey(v, collate, encoding);
      k.n = n; k.pgno = entry.pgno; k.i = entry.i;
      if (k.cut) this.notes.add('long');
      if ((after && order(k, after) <= 0) || (worst && order(k, worst) >= 0)) return true;
      if (Buffer.isBuffer(k.v)) k.v = Buffer.from(k.v);        // do not pin the page it came from
      bytes += size(k);
      kept.push(k);
      if (kept.length >= limit * 2 || bytes > SORT_BYTES * 2) trim();
      return true;
    });
    trim();
    for (const k of kept) this.places.push(k.pgno, k.i, k.n);
    this.tailKey = kept[kept.length - 1] || after;
    this.total = matched;
    this.passes = (this.passes || 0) + 1;
    this.progress = 1;
    if (this.places.length >= matched || !kept.length) this.done = true;
  }

  // An index on exactly this column already holds the order, so only the shown rows need reading.
  sortIndex() {
    const { table: t, sort } = this;
    const col = t.columns[sort.column];
    if (sort.column === ROWID) return { rowid: true };
    if (t.withoutRowid || t.raw || col.field < 0) return null;
    if (col.alias) return { rowid: true };
    if (col.dflt && col.value === undefined) return null;
    const collate = this.collation();
    return t.indexes.find((ix) => {
      const d = ix.def;
      if (!d || d.partial || d.columns.length !== 1 || !ix.root) return false;
      const [k] = d.columns;
      return k.name && lower(k.name) === lower(col.name) && !k.desc &&
        (k.collate || col.collate || 'BINARY').toUpperCase() === collate && !(col.collate && collate === 'BINARY' && col.collate.toUpperCase() !== 'BINARY');
    }) || null;
  }

  async byIndex(ix, count, signal) {
    const { view, table: t, sort } = this;
    if (!this.cursor) {
      this.via = ix.rowid ? 'row id' : ix.name;
      this.cursor = ix.rowid ? view.cursor(t) : new Cursor(view.snap, ix.root, true);
      this.ok = await (sort.desc ? this.cursor.last() : this.cursor.first());
      this.lookup = view.cursor(t);
    }
    while (this.ok && this.places.length < count) {
      signal?.throwIfAborted();
      const e = this.cursor.entry;
      if (ix.rowid) this.places.push(e.pgno, e.i, sort.desc ? NaN : this.places.length);
      else {
        const { types } = await e.layout();
        const rowid = await e.field(types.length - 1);
        if (typeof rowid !== 'bigint') throw corrupt(`index "${ix.name}" has an entry without a row id.`);
        const row = this.lookup;
        if (!await row.seekRowid(rowid) || row.rowid !== rowid) throw corrupt(`index "${ix.name}" lists a row (${rowid}) that is not in the table.`);
        this.places.push(row.top.node.pgno, row.top.i, NaN);
      }
      this.ok = await (sort.desc ? this.cursor.prev() : this.cursor.next());
    }
    if (!this.ok) { this.done = true; this.total = this.places.length; }
  }

  async page(from, size, signal, onProgress) {
    await this.need(from + size + 1, signal, onProgress);
    return this.found(from, size);
  }

  // The rows known so far, without reading on.
  async found(from, size) {
    const t = this.table;
    const to = Math.min(this.places.length, from + size);
    const entries = [], numbers = [];
    for (let k = from; k < to; k++) {
      const p = this.places.at(k);
      entries.push(await this.view.entryAt(t, p.pgno, p.i));
      numbers.push(Number.isNaN(p.n) ? null : p.n);
    }
    return { table: t, entries, numbers, before: from > 0, after: this.places.length > to || !this.done, total: this.done || this.sort ? this.total : null, error: this.error || null };
  }

  get bytes() { return this.view.snap.files.bytesRead - this.bytesAt; }
}

module.exports = { Database, View, Missing, SORT_WINDOW, ANY, ROWID };
