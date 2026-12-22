'use strict';
// Answers the page's messages. Knows nothing of VS Code: `ui` supplies post, copy and save.

const { createHash } = require('node:crypto');
const { ROWID, ANY, Missing } = require('./database');
const { Part } = require('./record');
const { realToText, isBlob, csvRow, tsvField, plain, jsonValue, indentJson, imageType } = require('./format');

const PAGE_ROWS = 500;
const CELL_BYTES = 1024;               // of a long value, read for the grid
const CELL_CHARS = 300;
const PANEL_BYTES = 1024 * 1024;       // of a long value, read for the value panel
const IMAGE_BYTES = 8 * 1024 * 1024;
const COPY_BYTES = 64 * 1024 * 1024;
const COUNT_BYTES = 1024 * 1024;       // a table is counted unasked when this much reading is enough
const COUNT_TOTAL = 24 * 1024 * 1024;

// One grid cell for the page: [kind, text, stored bytes when cut, 1 when not valid text].
function gridCell(v) {
  if (v === null) return null;
  if (typeof v === 'bigint') return ['i', String(v)];
  if (typeof v === 'number') return ['r', realToText(v)];
  if (v instanceof Missing) return ['m', v.reason];
  if (isBlob(v)) {
    const bytes = v instanceof Part ? v.bytes : v;
    return ['b', bytes.toString('hex', 0, 12), v instanceof Part ? v.size : v.length];
  }
  const text = typeof v === 'string' ? v : v.text;
  const cut = (v instanceof Part && v.cut) || text.length > CELL_CHARS;
  let head = text;
  if (text.length > CELL_CHARS) head = text.slice(0, /[\ud800-\udbff]/.test(text[CELL_CHARS - 1]) ? CELL_CHARS - 1 : CELL_CHARS);
  return ['t', head, cut ? (v instanceof Part ? v.size : Buffer.byteLength(v)) : 0, v instanceof Part && v.invalid ? 1 : 0];
}

// Changes whenever the table's definition does. The page compares it to notice other columns under the same table name.
const schemaOf = (t) => createHash('sha1').update(`${t.kind}\n${t.sql}`).digest('base64').slice(0, 12);

function describe(view, name) {
  const { header, nPages, pageSize, encoding, wal, journal } = view.snap;
  return {
    type: 'db', name, generation: view.generation,
    tables: view.tables.map((t) => ({ name: t.name, kind: t.kind, module: t.module, internal: !!t.internal, schema: schemaOf(t), count: t.counts?.total ?? null })),
    info: { size: view.snap.stat.db.size, pages: nPages, pageSize, encoding: { utf8: 'UTF-8', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE' }[encoding], freePages: header?.freePages ?? 0,
      wal: wal && { pages: wal.pages, size: view.snap.stat.wal.size }, journal: !!journal, userVersion: header?.userVersion ?? 0, applicationId: header?.applicationId ?? 0,
      autoVacuum: !!header?.autoVacuum, sqlite: header?.sqliteVersion ? [Math.floor(header.sqliteVersion / 1e6), Math.floor(header.sqliteVersion / 1000) % 1000, header.sqliteVersion % 1000].join('.') : '' },
  };
}

function structure(view, t) {
  return {
    columns: t.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk, notNull: !!c.notNull, unique: !!c.unique, dflt: c.dfltSql, collate: c.collate, generated: c.generated, expr: c.expr, alias: !!c.alias })),
    sql: t.sql, withoutRowid: !!t.withoutRowid, strict: !!t.strict, problem: t.problem,
    indexes: t.indexes.map((x) => ({ name: x.name, sql: x.sql })),
    triggers: view.triggers.filter((x) => x.tbl.toLowerCase() === t.name.toLowerCase()).map((x) => ({ name: x.name, sql: x.sql })),
  };
}

const VALID_OPS = new Set(['contains', 'lacks', '=', '!=', '<', '<=', '>', '>=', 'null', 'notnull']);

// The page names columns, because places in the table change when columns are added, dropped or reordered.
// Only "any column" and "the row id", which have no name of their own, are numbers.
const isColumn = (c) => typeof c === 'string' || c === ANY || c === ROWID;

function cleanQuery(q) {
  if (!q || (!q.filter && !q.sort)) return null;
  const out = {};
  if (q.filter) {
    if (!VALID_OPS.has(q.filter.op) || !isColumn(q.filter.column)) throw new Error('Unknown filter.');
    out.filter = { column: q.filter.column, op: q.filter.op, value: String(q.filter.value ?? '') };
  }
  if (q.sort) {
    if (!isColumn(q.sort.column) || q.sort.column === ANY) throw new Error('Unknown sort.');
    out.sort = { column: q.sort.column, desc: !!q.sort.desc };
  }
  return out;
}

// SQLite takes column names that differ only in the case of A to Z for the same name.
const fold = (s) => s.replace(/[A-Z]+/g, (x) => x.toLowerCase());

// Finds the columns of a query in the table as it is now. A filter or sort whose column is gone is left out and
// reported. `run` has places, for the reader; `query` has names, for the page.
function locate(t, asked) {
  const run = {}, query = {}, dropped = [];
  for (const what of ['filter', 'sort']) {
    const part = asked?.[what];
    if (!part) continue;
    let at = part.column, name = at, why = null;
    if (typeof name === 'string') {
      at = t.columns.findIndex((c) => c.name === name);
      if (at < 0) at = t.columns.findIndex((c) => fold(c.name) === fold(name));
      if (at < 0) why = 'gone';                       // not to be taken for ANY, which is -1
      else if (t.columns[at].generated === 'virtual') why = 'computed';
      name = t.columns[at]?.name;
    } else if (at === ROWID && !t.rowidName) why = 'gone';
    if (why) { dropped.push({ what, why, column: part.column === ROWID ? null : part.column }); continue; }
    run[what] = { ...part, column: at };
    query[what] = { ...part, column: name };
  }
  const any = run.filter || run.sort;
  return { run: any ? run : null, query: any ? query : null, dropped };
}

function createHost({ db, name, ui, owner }) {
  const running = new Map();
  let closed = false, rowsId = null, shown = 0, checking = false;
  const post = (m) => { if (!closed) ui.post(m); };
  const meter = () => ({ read: db.files.bytesRead, size: db.files.size, touched: Buffer.from(db.files.touched).toString('hex').replace(/0(.)/g, '$1') });

  const stale = () => Object.assign(new Error('The database changed.'), { code: 'STALE' });
  const same = (view, m) => { if (view.generation !== m.generation) throw stale(); };

  async function rowsOf(view, t, page) {
    const rows = [];
    for (const e of page.entries) {
      const cells = [];
      for (let c = 0; c < t.columns.length; c++) cells.push(gridCell(await view.cell(t, c, e, CELL_BYTES)));
      rows.push({ p: [e.pgno, e.i], id: e.rowid === null ? null : String(e.rowid), cells });
    }
    return { rows, numbers: page.numbers, before: page.before, after: page.after, total: page.total, error: page.error };
  }

  const head = (view, t) => ({
    table: t.name, generation: view.generation, schema: schemaOf(t), rowidName: t.rowidName || null, withoutRowid: !!t.withoutRowid, problem: t.problem,
    columns: t.columns.map((c) => ({ name: c.name, type: c.type, pk: c.pk, alias: !!c.alias, generated: c.generated })),
  });

  // Progress reports, at most ten a second.
  function reporter(id, extra) {
    let last = Date.now();
    return (p) => {
      const now = Date.now();
      if (now - last < 100) return;
      last = now;
      post({ type: 'progress', id, ...extra(p), meter: meter() });
    };
  }

  // The page after or before rows that were read from an older state of the file. `near` tells where those rows
  // were: the row ids at their ends, the number of the first (from 0, when known) and how many.
  async function beside(view, m, id, signal) {
    const page = (at) => view.page(m.table, at, PAGE_ROWS, owner);
    const near = m.near || {}, t = await view.readable(m.table);
    const numbered = async (number) => {
      if (number > 0 && !t.counts) await view.count(m.table, { signal, onProgress: reporter(id, (fraction) => ({ fraction, what: 'count' })) });
      return page(number > 0 ? { number } : { first: true });
    };
    const rowid = (x) => !t.withoutRowid && x !== null && x !== undefined && BigInt(x);
    if (m.at.after) {
      const last = rowid(near.last);
      if (near.number === 0 && near.count === PAGE_ROWS) {
        const p = await page({ first: true });
        return p.after ? page({ after: true }) : p;
      }
      if (typeof last === 'bigint' && last < 2n ** 63n - 1n) return page({ rowid: last + 1n });
      return Number.isInteger(near.number) ? numbered(near.number + near.count) : page({ last: true });
    }
    const first = rowid(near.first);
    if (typeof first === 'bigint') {
      const p = await page({ rowid: first });
      return p.before && p.entries[0].rowid >= first ? page({ before: true }) : p;
    }
    if (Number.isInteger(near.number)) return numbered(Math.max(0, near.number - PAGE_ROWS));
    const p = await page({ last: true });
    return p.before ? page({ before: true }) : p;
  }

  const handlers = {
    async open() {
      const view = await db.view(undefined, true);
      shown = view.generation;
      post({ ...describe(view, name), meter: meter() });
      quickCounts(view).catch(() => {});
    },

    async rows(m, signal) {
      const asked = cleanQuery(m.query);
      const id = m.id;
      if (rowsId !== null && rowsId !== id) running.get(rowsId)?.abort(new Error('replaced'));
      rowsId = id;
      const reply = await db.read(async (view) => {
        const now = await view.readable(m.table);
        const { run, query, dropped } = locate(now, asked);
        if (!query) {
          let at = asked ? { first: true } : { ...m.at };
          if (at.rowid !== undefined && now.withoutRowid) at = { first: true };      // made again without row ids
          if (at.rowid !== undefined) at.rowid = BigInt.asIntN(64, BigInt(at.rowid));
          if (at.number > 0) {
            const t = await view.readable(m.table);
            if (!t.counts) await view.count(m.table, { signal, onProgress: reporter(id, (fraction) => ({ fraction, what: 'count' })) });
            signal.throwIfAborted();
          }
          const page = (at.after || at.before) && m.generation !== view.generation ? await beside(view, m, id, signal) : await view.page(m.table, at, PAGE_ROWS, owner);
          const found = at.rowid === undefined ? undefined : page.entries.some((e) => e.rowid === at.rowid);
          return { ...head(view, page.table), ...await rowsOf(view, page.table, page), found, dropped, notes: [] };
        }
        const s = view.session(m.table, run, owner);
        const from = dropped.length ? 0 : m.from || 0;
        const info = () => ({ from, query, dropped, notes: [...s.notes], scanned: s.scanned, via: s.via || null, passes: s.passes || 0, bytes: s.bytes, sortWindow: s.sort && s.done === false ? s.places.length : null });
        let sent = -1, sentAt = Date.now(), sending = false;
        const report = reporter(id, () => ({ fraction: s.progress, scanned: s.scanned, matches: s.sort ? null : s.places.length, what: s.sort ? 'sort' : 'filter' }));
        const progress = () => {
          report();
          // Show matches while the search goes on, instead of an empty grid.
          if (s.sort || sending || s.places.length === sent || s.places.length <= from || Date.now() - sentAt < 500) return;
          sending = true;
          sent = s.places.length;
          (async () => {
            const page = await s.found(from, PAGE_ROWS);
            const part = { type: 'rows', id, partial: true, ...head(view, page.table), ...await rowsOf(view, page.table, page), ...info(), meter: meter() };
            if (running.get(id)?.signal === signal && !signal.aborted && await view.snap.valid()) post(part);
          })().catch(() => {}).finally(() => { sending = false; sentAt = Date.now(); });
        };
        let page, stopped = false;
        try { page = await s.page(from, PAGE_ROWS, signal, progress); } catch (e) {
          if (!signal.aborted || signal.reason?.message !== 'stopped' || s.sort) throw e;
          stopped = true;
          page = await s.found(from, PAGE_ROWS);
        }
        return { ...head(view, page.table), ...await rowsOf(view, page.table, page), ...info(), stopped };
      }, null);
      running.delete(id);
      post({ type: 'rows', id, ...reply, meter: meter() });
      notice(reply.generation);
    },

    async count(m, signal) {
      const total = await db.read((view) => view.count(m.table, { signal, onProgress: reporter(m.id, (fraction) => ({ fraction, what: 'count' })) }), signal);
      post({ type: 'count', id: m.id, table: m.table, total, meter: meter() });
    },

    async structure(m) {
      const reply = await db.read(async (view) => {
        const t = view.table(m.table);
        if (t.raw) await view.readable(m.table);
        return { table: t.name, kind: t.kind, module: t.module, generation: view.generation, ...structure(view, t) };
      });
      post({ type: 'structure', id: m.id, ...reply, meter: meter() });
    },

    async value(m) {
      const reply = await db.read(async (view) => {
        same(view, m);
        const t = await view.readable(m.table);
        const e = await view.entryAt(t, ...m.place);
        let v = await view.cell(t, m.column, e, PANEL_BYTES);
        if (v instanceof Part && v.kind === 'blob' && v.size <= IMAGE_BYTES && imageType(v.bytes)) v = await view.cell(t, m.column, e);
        return present(v, t.columns[m.column]);
      });
      post({ type: 'value', id: m.id, ...reply, meter: meter() });
    },

    // Reads the chosen cells again in full, so a copy never holds a shortened value.
    async copy(m, signal) {
      const text = await db.read(async (view) => {
        same(view, m);
        const t = await view.readable(m.table);
        const { rows, missing } = await values(view, t, m, signal);
        if (missing) throw new Error('The selection includes a computed column, whose values are not stored in the file. Leave that column out.');
        const names = m.columns.map((c) => (c === ROWID ? t.rowidName : t.columns[c].name));
        if (m.format === 'json') return '[\n' + rows.map((r) => '  {' + r.map((v, i) => `${JSON.stringify(names[i])}: ${jsonValue(v)}`).join(', ') + '}').join(',\n') + '\n]';
        if (rows.length === 1 && m.columns.length === 1 && !m.header) return plain(rows[0][0]);
        return (m.header ? [names.map(tsvField).join('\t')] : []).concat(rows.map((r) => r.map(tsvField).join('\t'))).join('\n');
      }, signal);
      await ui.copy(text);
      post({ type: 'copied', id: m.id, rows: m.places.length, columns: m.columns.length, format: m.format, header: !!m.header });
    },

    async csv(m, signal) {
      const out = await db.read(async (view) => {
        same(view, m);
        const t = await view.readable(m.table);
        const kept = m.columns.filter((c) => c === ROWID || t.columns[c].generated !== 'virtual');
        const { rows, missing } = await values(view, t, { ...m, columns: kept }, signal);
        if (missing) throw new Error('Some values are defaults this viewer cannot work out, so the file was not written.');
        const names = kept.map((c) => (c === ROWID ? t.rowidName : t.columns[c].name));
        return { data: Buffer.concat([csvRow(names), ...rows.map(csvRow)]), left: m.columns.length - kept.length };
      }, signal);
      const where = await ui.save(`${m.table.replace(/[^\p{L}\p{N}_.-]+/gu, '_') || 'table'}.csv`, out.data);
      post({ type: 'saved', id: m.id, where, rows: m.places.length, left: out.left });
    },

    async saveValue(m, signal) {
      const { data, ext } = await db.read(async (view) => {
        same(view, m);
        const t = await view.readable(m.table);
        const v = await view.cell(t, m.column, await view.entryAt(t, ...m.place));
        if (Buffer.isBuffer(v)) return { data: Buffer.from(v), ext: (imageType(v) || 'x/bin').split('/')[1].replace('jpeg', 'jpg') };
        const text = plain(v);
        return { data: v instanceof Part && v.encoding === 'utf8' ? v.bytes : Buffer.from(text), ext: indentJson(text) !== null ? 'json' : 'txt' };
      }, signal);
      const where = await ui.save(`${m.table}-${m.label || 'value'}.${ext}`.replace(/[^\p{L}\p{N}_.-]+/gu, '_'), data);
      post({ type: 'saved', id: m.id, where });
    },
  };

  async function values(view, t, m, signal) {
    let bytes = 0, missing = false;
    const rows = [];
    for (const place of m.places) {
      signal.throwIfAborted();
      const e = await view.entryAt(t, ...place);
      const row = [];
      for (const c of m.columns) {
        const v = await view.cell(t, c, e);
        if (v instanceof Missing) missing = true;
        bytes += typeof v === 'string' ? v.length : Buffer.isBuffer(v) ? v.length * 2 : v instanceof Part ? v.size : 8;
        if (bytes > COPY_BYTES) throw new Error('That is more than 64 MB. Choose fewer rows or columns.');
        row.push(Buffer.isBuffer(v) ? Buffer.from(v) : v);
      }
      rows.push(row);
    }
    return { rows, missing };
  }

  function present(v, col) {
    if (v === null) return { kind: 'null' };
    if (v instanceof Missing) return { kind: 'missing', reason: v.reason, expr: v.reason === 'virtual' ? col?.expr : col?.dfltSql };
    if (typeof v === 'bigint') return { kind: 'integer', text: String(v) };
    if (typeof v === 'number') return { kind: 'real', text: realToText(v) };
    if (isBlob(v)) {
      const b = v instanceof Part ? v.bytes : v;
      const image = Buffer.isBuffer(v) && imageType(b);
      return { kind: 'blob', size: v instanceof Part ? v.size : v.length, hex: b.toString('hex', 0, 4096), image: image ? `data:${image};base64,${b.toString('base64')}` : null };
    }
    const text = typeof v === 'string' ? v : v.text;
    const cut = v instanceof Part && v.cut;
    return { kind: 'text', text, size: v instanceof Part ? v.size : Buffer.byteLength(v), cut, invalid: v instanceof Part && v.invalid, json: cut ? null : indentJson(text) };
  }

  // Row counts for the list of tables, where a little reading is enough.
  async function quickCounts(view) {
    const start = db.files.bytesRead;
    const counts = {};
    let last = Date.now();
    for (const t of view.tables) {
      if (closed || view !== db.current || db.files.bytesRead - start > COUNT_TOTAL) break;
      if (t.kind !== 'table') continue;
      try {
        const n = await view.count(t.name, { maxPages: Math.max(8, COUNT_BYTES / view.snap.pageSize) });
        if (n !== null) counts[t.name] = n;
      } catch { /* reported when the table is opened */ }
      if (Date.now() - last > 200) { last = Date.now(); if (await view.snap.valid()) post({ type: 'counts', generation: view.generation, counts, meter: meter() }); }
    }
    if (await view.snap.valid()) post({ type: 'counts', generation: view.generation, counts, meter: meter() });
  }

  // The list of tables was made from an older picture: send the new one.
  function notice(generation) {
    if (generation <= shown) return;
    shown = generation;
    if (db.current) post({ ...describe(db.current, name), update: true, meter: meter() });
  }

  return {
    async handle(m) {
      if (closed || !m || typeof m.type !== 'string') return;
      if (m.type === 'cancel') { running.get(m.target)?.abort(new Error('stopped')); return; }
      if (!Object.hasOwn(handlers, m.type)) return;
      const control = new AbortController();
      running.set(m.id, control);
      try { await handlers[m.type](m, control.signal); } catch (e) {
        if (control.signal.aborted && control.signal.reason?.message === 'replaced') return;
        const stopped = control.signal.aborted;
        post({ type: 'error', id: m.id, request: m.type, code: stopped ? 'STOPPED' : e.code || 'ERROR', message: stopped ? 'Stopped.' : friendly(e), meter: meter() });
      } finally { if (running.get(m.id) === control) running.delete(m.id); }
    },
    // The file watcher saw something. Tell the page only when the content is really newer.
    async changed() {
      if (closed || checking) return;
      checking = true;
      try {
        const view = await db.view(undefined, true);
        if (view.generation > shown) {
          shown = view.generation;
          post({ ...describe(view, name), update: true, changed: true, meter: meter() });
          quickCounts(view).catch(() => {});
        }
      } catch (e) { post({ type: 'error', request: 'open', code: e.code || 'ERROR', message: friendly(e) }); } finally { checking = false; }
    },
    dispose() {
      closed = true;
      for (const c of running.values()) c.abort(new Error('replaced'));
      db.current?.owners.delete(owner);
    },
  };
}

function friendly(e) {
  if (e.code === 'ENOENT') return 'The file no longer exists.';
  if (e.code === 'EACCES' || e.code === 'EPERM') return 'You do not have permission to read this file.';
  return String(e?.message || e);
}

module.exports = { createHost, gridCell, PAGE_ROWS };
