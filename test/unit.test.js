'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fresh, make, python, open, rows } = require('./helpers');
const { indentJson, csvRow, tsvField, realToText } = require('../src/format');
const { createHost, gridCell } = require('../src/host');
const { MemoryFiles } = require('../src/files');
const { Database } = require('../src/database');
const { compare } = require('./compare');

test('200 random databases: every value, order, filter and jump agrees with SQLite', async () => {
  const dir = fs.mkdtempSync(path.join(path.dirname(fresh()), 'random-'));
  const seen = { files: 0, tables: 0, values: 0, virtual: 0, wal: 0, sorts: 0, viaIndex: 0, filters: 0, long: 0, badUtf16: 0 };
  const made = spawnSync('python3', [path.join(__dirname, 'make_random.py'), dir, '900001', '200'], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.db'))) await compare(path.join(dir, f), seen);
  assert.equal(seen.files, 200);
  assert.ok(seen.values > 500000 && seen.wal > 40 && seen.sorts > 500 && seen.filters > 300, JSON.stringify(seen));
});

test('sorting past the rows kept in memory continues in order', async () => {
  const f = make('CREATE TABLE t(a INT, b TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n LIMIT 65000) INSERT INTO t SELECT (i * 7919) % 5003, \'x\' || i FROM n;');
  const db = await open(f);
  for (const desc of [false, true]) {
    const s = (await db.view()).session('t', { sort: { column: 0, desc } });
    const got = [];
    for (let from = 0; ; from += 7000) { const p = await s.page(from, 7000); got.push(...p.entries.map((e) => Number(e.rowid))); if (!p.after) break; }
    assert.ok(s.passes > 3);
    const want = JSON.parse(python(`print(json.dumps([r[0] for r in sqlite3.connect(sys.argv[1]).execute('SELECT rowid FROM t ORDER BY a ${desc ? 'DESC' : ''}, rowid ${desc ? 'DESC' : ''}')]))`, f));
    assert.deepEqual(got, want);
  }
  await db.close();
});

test('a stopped filter keeps what it found and can go on', async () => {
  const f = make('CREATE TABLE t(a INT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n LIMIT 900000) INSERT INTO t SELECT i FROM n;');
  const db = await open(f), got = [];
  const host = createHost({ db, name: 'x', owner: 'o', ui: { post: (m) => got.push(m) } });
  // A column is asked for by name: a place in the table is refused, not guessed at.
  await host.handle({ type: 'rows', id: 9, table: 't', query: { filter: { column: 0, op: '=', value: '1' } } });
  assert.match(got.at(-1).message, /Unknown filter/);
  const run = host.handle({ type: 'rows', id: 1, table: 't', query: { filter: { column: 'a', op: 'contains', value: '7777' } } });
  await new Promise((r) => { const t = setInterval(() => { if (db.current?.owners.get('o')?.session?.scanned > 60000) { clearInterval(t); r(); } }, 1); });
  await host.handle({ type: 'cancel', id: 2, target: 1 });
  await run;
  const first = got.findLast((m) => m.type === 'rows');
  assert.equal(first.stopped, true);
  assert.ok(first.scanned < 900000);
  await host.handle({ type: 'rows', id: 3, table: 't', query: { filter: { column: 'a', op: 'contains', value: '7777' } } });
  const all = got.findLast((m) => m.type === 'rows');
  const want = spawnSync('/usr/bin/sqlite3', [f, "SELECT a FROM t WHERE instr(a, '7777')"], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.deepEqual(all.rows.map((r) => r.cells[0][1]), want.slice(0, 500));
  assert.equal(all.total, want.length);
  await db.close();
});

test('opening and paging a table reads a small part of the file', async () => {
  const f = make('CREATE TABLE t(a INT, b TEXT); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n LIMIT 400000) INSERT INTO t SELECT i, hex(randomblob(60)) FROM n;');
  const db = await open(f);
  await db.read((v) => v.page('t', { first: true }, 500));
  await db.read((v) => v.page('t', { last: true }, 500));
  await db.read((v) => v.page('t', { rowid: 200000n }, 500));
  assert.ok(db.files.bytesRead < 500000 && fs.statSync(f).size > 40e6, String(db.files.bytesRead));
  await db.close();
});

test('a value of 40 MB: a short look reads little, the whole is right', async () => {
  const f = fresh();
  python(`import hashlib
c = sqlite3.connect(sys.argv[1]); b = bytes(range(251)) * 160000
c.execute('CREATE TABLE t(a BLOB, b TEXT)'); c.execute('INSERT INTO t VALUES(?, ?)', (b, 'after')); c.commit()`, f);
  const db = await open(f), view = await db.view();
  const e = (await view.page('t', { first: true }, 1)).entries[0];
  assert.deepEqual(gridCell(await view.cell(view.table('t'), 0, e, 1024)), ['b', '000102030405060708090a0b', 40160000]);
  assert.ok(db.files.bytesRead < 100000);
  assert.equal(await view.cell(view.table('t'), 1, e), 'after');
  const whole = await view.cell(view.table('t'), 0, e);
  assert.equal(whole.length, 40160000);
  assert.ok(whole.every((x, i) => x === i % 251));
  await db.close();
});

test('files in memory give the same rows, their log included', async () => {
  const f = fresh();
  python(`import shutil
c = sqlite3.connect(sys.argv[1] + '.w', isolation_level=None); c.execute('PRAGMA journal_mode=WAL'); c.execute('CREATE TABLE t(a)'); c.executemany('INSERT INTO t VALUES(?)', [(i,) for i in range(3000)])
shutil.copyfile(sys.argv[1] + '.w', sys.argv[1]); shutil.copyfile(sys.argv[1] + '.w-wal', sys.argv[1] + '-wal')`, f);
  const db = new Database(new MemoryFiles({ db: fs.readFileSync(f), wal: fs.readFileSync(f + '-wal') }));
  assert.deepEqual((await rows(db, 't')).map((r) => Number(r[0])), Array.from({ length: 3000 }, (_, i) => i));
});

test('text forms: JSON, CSV, TSV and REAL', () => {
  assert.equal(indentJson('{"a":[1,{}, [ ]],"n":12345678901234567890,"n":1.0,"s":"{\\"x\\":1}"}'), '{\n  "a": [\n    1,\n    {},\n    []\n  ],\n  "n": 12345678901234567890,\n  "n": 1.0,\n  "s": "{\\"x\\":1}"\n}');
  for (const s of ['{bad', '12', 'text', '[1,]', '']) assert.equal(indentJson(s), null);
  assert.equal(csvRow([null, '', 'a,b', 'q"q', 5n, 1, Buffer.from([255])]).toString(), ',"","a,b","q""q",5,1.0,X\'ff\'\r\n');
  assert.equal(tsvField('a\tb'), '"a\tb"');
  assert.deepEqual([1, 0.1, -0, 1e21, 1 / 0].map(realToText), ['1.0', '0.1', '-0.0', '1e+21', 'Inf']);
});

test('the source never opens a file for writing, starts a program or goes online', () => {
  const src = path.join(__dirname, '..', 'src');
  const all = fs.readdirSync(src).map((n) => fs.readFileSync(path.join(src, n), 'utf8')).join('\n').replace('vscode.workspace.fs.writeFile(target, data)', '');   // the CSV or value the user saves
  assert.doesNotMatch(all, /child_process|node:https?|node:net|fetch\(|fs\.(promises\.)?(writeFile|appendFile|truncate|unlink|rm|rename|copyFile|createWriteStream|utimes)/);
  assert.deepEqual([...all.matchAll(/promises\.open\([^)]*\)/g)].map((m) => m[0]), ["promises.open(this.paths[which], 'r')"]);
});
