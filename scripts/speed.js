'use strict';
// Speed and reading on a large local database.   node scripts/speed.js <rows in millions> [folder]
// Makes the file with SQLite, checks answers against it, prints one JSON line, removes its own file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { LocalFiles } = require('../src/files');
const { Database } = require('../src/database');
const { gridCell } = require('../src/host');

(async () => {
  const millions = Number(process.argv[2] || 1), dir = fs.mkdtempSync(path.join(process.argv[3] || os.tmpdir(), 'sqlite-speed-'));
  const file = path.join(dir, 'large.db');
  const sql = (q, ...a) => { const r = spawnSync('/usr/bin/sqlite3', [...a, file], { input: q, encoding: 'utf8', maxBuffer: 1 << 26 }); if (r.status) throw new Error(r.stderr); return r.stdout.trim(); };
  try {
    sql(`PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
CREATE TABLE log(id INTEGER PRIMARY KEY, at INTEGER, level TEXT, value REAL, message TEXT);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT ${Math.round(millions * 1e6)})
INSERT INTO log SELECT i * 3, 1700000000 + i, CASE i % 97 WHEN 0 THEN 'error' ELSE 'info' END, ((i * 7919) % 1000003) / 8.0, 'request ' || i || ' for /items/' || ((i * 31) % 9973) || ' took a while and then finished with a line of text of ordinary length ' || hex(i) FROM n;
CREATE INDEX log_value ON log(value);`);
    const size = fs.statSync(file).size, rows = Math.round(millions * 1e6);
    const out = { size, rows };
    const timed = async (name, work) => {
      const files = db?.files, before = files?.bytesRead || 0, t = performance.now();
      const result = await work();
      out[name] = { ms: Math.round((performance.now() - t) * 10) / 10, read: (db.files.bytesRead - before) };
      return result;
    };
    let db = null;
    const cells = async (view, page) => { for (const e of page.entries) for (let c = 0; c < page.table.columns.length; c++) gridCell(await view.cell(page.table, c, e, 1024)); return page; };
    const ids = (page) => page.entries.map((e) => String(e.rowid));
    const same = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${a.slice(0, 3)} is not ${b.slice(0, 3)}`); };
    await timed('open and first 500 rows', async () => { db = new Database(await LocalFiles.open(file)); await db.read(async (v) => cells(v, await v.page('log', { first: true }, 500))); });
    await timed('next 500', () => db.read(async (v) => cells(v, await v.page('log', { after: true }, 500))));
    const last = await timed('last 500', () => db.read(async (v) => cells(v, await v.page('log', { last: true }, 500))));
    same(ids(last), sql('SELECT id FROM (SELECT id FROM log ORDER BY id DESC LIMIT 500) ORDER BY id;').split('\n'), 'last');
    const mid = Math.round(rows / 2) * 3 + 1;
    same(ids(await timed('go to row id', () => db.read(async (v) => cells(v, await v.page('log', { rowid: BigInt(mid) }, 500))))), sql(`SELECT id FROM log WHERE id >= ${mid} ORDER BY id LIMIT 500;`).split('\n'), 'row id');
    same(ids(await timed('sort by an indexed column, first 500', () => db.read(async (v) => cells(v, await v.session('log', { sort: { column: 3, desc: true } }).page(0, 500))))), sql('SELECT id FROM log ORDER BY value DESC, id DESC LIMIT 500;').split('\n'), 'indexed sort');
    if (await timed('count all rows', () => db.read((v) => v.count('log'))) !== rows) throw new Error('count');
    await timed('go to a row number', () => db.read(async (v) => { const p = await cells(v, await v.page('log', { number: rows - 12345 }, 500)); if (p.entries[0].rowid !== BigInt((rows - 12344) * 3)) throw new Error('row number'); }));
    const want = `/items/${(rows * 31) % 9973} `;
    const found = await timed('filter the whole table (message contains)', () => db.read((v) => v.session('log', { filter: { column: 4, op: 'contains', value: want } }).page(0, 1e6)));
    same(ids(found), sql(`SELECT id FROM log WHERE instr(message, '${want}') ORDER BY id;`).split('\n'), 'filter');
    same(ids(await timed('sort by an unindexed column, first 500', () => db.read(async (v) => cells(v, await v.session('log', { sort: { column: 4, desc: false } }).page(0, 500))))), sql('SELECT id FROM log ORDER BY message, id LIMIT 500;').split('\n'), 'sort');
    out.memory = process.memoryUsage().rss;
    await db.close();
    console.log(JSON.stringify(out, null, 1));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})();
