'use strict';
// Databases that another program has open, or left behind half-written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { fresh, python, make, partner, open, rows, enc } = require('./helpers');

const beside = (file) => fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(path.basename(file))).sort();
const hashes = (file) => beside(file).filter((n) => !n.endsWith('-shm')).map((n) => n + crypto.createHash('sha256').update(fs.readFileSync(path.join(path.dirname(file), n))).digest('hex')).join();
const typed = (list) => JSON.stringify(list.map((r) => r.map(enc)));

// What the sqlite3 library reads from copies of the given files.
function sqliteReads(file, sql) {
  const copy = fresh();
  for (const s of ['', '-wal', '-journal']) if (fs.existsSync(file + s)) fs.copyFileSync(file + s, copy + s);
  return JSON.parse(python('c = sqlite3.connect(sys.argv[1]); print(json.dumps(c.execute(sys.argv[2]).fetchall()))', copy, sql));
}

test('a WAL held open by another process: committed rows are shown, uncommitted ones are not', async () => {
  const file = fresh();
  const p = partner(`
c = sqlite3.connect(sys.argv[1], isolation_level=None)
c.execute('PRAGMA journal_mode=WAL'); c.execute('PRAGMA wal_autocheckpoint=0'); c.execute('PRAGMA cache_size=5'); c.execute('PRAGMA cache_spill=5')
c.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
c.executemany('INSERT INTO t(v) VALUES(?)', [('first' * 40,)] * 500)
c.execute('BEGIN'); c.execute("UPDATE t SET v = 'uncommitted' || id"); c.execute("INSERT INTO t(v) VALUES('no')")
print('ready')
for line in sys.stdin:
    c.execute(line.strip()); print('ok')
`, file);
  try {
    await p.hear();
    const before = hashes(file), names = beside(file);
    assert.ok(names.includes(path.basename(file) + '-wal'));
    const db = await open(file);
    let got = await rows(db, 't');
    assert.equal(got.length, 500);
    assert.ok(got.every((r) => r[1] === 'first'.repeat(40)));
    assert.equal(hashes(file), before);
    assert.deepEqual(beside(file), names);
    await p.say('COMMIT');
    // The old picture stays readable; a fresh look finds the commit.
    assert.equal((await db.view()).generation, 1);
    await db.view(undefined, true);
    got = await rows(db, 't');
    assert.equal(got.length, 501);
    assert.equal(got[7][1], 'uncommitted8');
    // After a checkpoint the main file changes under us: noticed, and read anew.
    await p.say('PRAGMA wal_checkpoint(TRUNCATE)');
    await p.say('DELETE FROM t WHERE id > 10');
    assert.equal((await db.view(undefined, true)) && (await rows(db, 't')).length, 10);
    await db.close();
  } finally { await p.end(); }
});

for (const mode of ['WAL', 'DELETE', 'TRUNCATE', 'PERSIST']) {
  test(`a busy writer in ${mode} mode never yields a mixture of two commits`, async () => {
    const file = fresh();
    const p = partner(`
c = sqlite3.connect(sys.argv[1], isolation_level=None, timeout=30)
c.execute('PRAGMA journal_mode=' + sys.argv[2]); c.execute('PRAGMA wal_autocheckpoint=40'); c.execute('PRAGMA synchronous=OFF'); c.execute('PRAGMA cache_size=8'); c.execute('PRAGMA cache_spill=8')
c.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, n INT, pad TEXT)')
c.executemany('INSERT INTO t(n, pad) VALUES(0, ?)', [('x' * 700,)] * 400)
print('ready')
import random
n = 0; end = time.time() + 6
while time.time() < end:
    n += 1
    c.execute('BEGIN'); c.execute('UPDATE t SET n = ?, pad = ?', (n, 'x' * random.choice([10, 700, 3000])))
    c.execute('COMMIT'); time.sleep(random.choice([0, 0.02, 0.2, 0.4]))
print('done')
`, file, mode);
    try {
      assert.equal(await p.hear(), 'ready');
      const done = p.hear();
      let over = false, last = -1, reads = 0, busy = 0;
      done.then((m) => { over = true; assert.equal(m, 'done'); });
      const db = await open(file);
      while (!over) {
        let got;
        try { await db.view(undefined, true); got = await rows(db, 't', 60); } catch (e) { if (e.code !== 'BUSY') throw e; busy++; continue; }
        const seen = new Set(got.map((r) => r[1]));
        assert.equal(got.length, 400);
        assert.equal(seen.size, 1, `rows of commits ${[...seen].join(', ')} together`);
        const n = Number(got[0][1]);
        assert.ok(n >= last, 'went back in time');
        last = n; reads++;
      }
      assert.ok(reads > 5, `only ${reads} reads, ${busy} busy`);
      await db.close();
    } finally { await p.end(); }
  });
}

test('a crash in the middle of a transaction: the journal\'s original pages are used', async () => {
  for (const auto of [0, 1]) {
    const file = fresh();
    const clean = python(`
import hashlib
c = sqlite3.connect(sys.argv[1], isolation_level=None)
c.execute('PRAGMA page_size=1024'); c.execute('PRAGMA auto_vacuum=' + sys.argv[2]); c.execute('PRAGMA cache_size=5'); c.execute('PRAGMA cache_spill=5')
c.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)')
c.executemany('INSERT INTO t(v) VALUES(?)', [('row %d ' % i * 20,) for i in range(2000)])
print(hashlib.sha256(open(sys.argv[1], 'rb').read()).hexdigest(), flush=True)
c.execute('BEGIN'); c.execute("UPDATE t SET v = 'half written'"); c.executemany('INSERT INTO t(v) VALUES(?)', [('new' * 300,)] * 500)
c.execute('DELETE FROM t WHERE id % 3 = 0')
os._exit(0)
`, file, String(auto));
    assert.ok(fs.existsSync(file + '-journal'), 'the crash left a journal');
    const before = hashes(file);
    assert.ok(!before.includes(clean.trim()), 'the unfinished transaction changed the file itself');
    const db = await open(file);
    assert.equal(typed(await rows(db, 't')), JSON.stringify(sqliteReads(file, 'SELECT id, v FROM t').map(([i, v]) => [['i', String(i)], ['t', Buffer.from(v).toString('hex')]])));
    assert.equal((await db.view()).snap.journal.pages > 0, true);
    assert.equal(hashes(file), before);
    await db.close();
  }
});

// Rewrites a log with big-endian checksums, as a big-endian computer would.
function bigEndianWal(wal) {
  const out = Buffer.from(wal), page = wal.readUInt32BE(8);
  out.writeUInt32BE(0x377f0683, 0);
  let s0 = 0, s1 = 0;
  const add = (from, to) => { for (let i = from; i < to; i += 8) { s0 = (s0 + out.readUInt32BE(i) + s1) >>> 0; s1 = (s1 + out.readUInt32BE(i + 4) + s0) >>> 0; } };
  add(0, 24); out.writeUInt32BE(s0, 24); out.writeUInt32BE(s1, 28);
  for (let at = 32; at + 24 + page <= out.length; at += 24 + page) {
    add(at, at + 8); add(at + 24, at + 24 + page);
    out.writeUInt32BE(s0, at + 16); out.writeUInt32BE(s1, at + 20);
  }
  return out;
}

test('damaged, cut, foreign and big-endian logs are treated as SQLite treats them', async () => {
  const file = fresh();
  python(`
import shutil
c = sqlite3.connect(sys.argv[1] + '.w', isolation_level=None)
c.execute('PRAGMA page_size=1024'); c.execute('PRAGMA journal_mode=WAL'); c.execute('PRAGMA wal_autocheckpoint=0')
c.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, v)'); c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
for i in range(30): c.execute('INSERT INTO t(v) VALUES(?)', ('v%d ' % i * 100,))
shutil.copyfile(sys.argv[1] + '.w', sys.argv[1]); shutil.copyfile(sys.argv[1] + '.w-wal', sys.argv[1] + '-wal')
`, file);
  const db0 = fs.readFileSync(file), wal = fs.readFileSync(file + '-wal'), frame = 1024 + 24;
  const variants = { whole: wal, 'cut in a frame': wal.subarray(0, 32 + frame * 20 + 500), 'cut to a header': wal.subarray(0, 32), 'cut in the header': wal.subarray(0, 20), 'empty': Buffer.alloc(0),
    'big-endian': bigEndianWal(wal), 'garbage after': Buffer.concat([wal, crypto.randomBytes(5000)]) };
  for (const [name, at] of [['page data', 32 + frame * 25 + 300], ['frame header', 32 + frame * 10 + 2], ['salt', 32 + frame * 12 + 9], ['log header', 13], ['magic', 0], ['commit size', 32 + frame * 30 + 7]]) {
    const b = Buffer.from(wal); b[at] ^= 0x41; variants[`flipped in ${name}`] = b;
  }
  const counts = new Set();
  for (const [name, bytes] of Object.entries(variants)) {
    for (const legacy of [false, true]) {          // the header may say "not in WAL mode" beside a log
      const f = fresh(), b = Buffer.from(db0);
      if (legacy) b[18] = b[19] = 1;
      fs.writeFileSync(f, b); fs.writeFileSync(f + '-wal', bytes);
      const want = sqliteReads(f, 'SELECT id, v FROM t');
      const db = await open(f);
      const got = (await rows(db, 't')).map(([i, v]) => [Number(i), v]);
      assert.deepEqual(got, want, `${name}, legacy ${legacy}`);
      counts.add(got.length);
      await db.close();
    }
  }
  assert.ok(counts.size > 4, 'the variants differ');
});

test('files that are not readable databases are refused with a reason', async () => {
  const write = (b) => { const f = fresh(); fs.writeFileSync(f, b); return f; };
  const refuse = async (b, code, words) => {
    const db = await open(write(b));
    await assert.rejects(db.view(), (e) => { assert.equal(e.code, code, e.message); assert.match(e.message, words); return true; });
    await db.close();
  };
  await refuse(crypto.randomBytes(40960), 'ENCRYPTED', /encrypted/);
  await refuse(Buffer.from('hello, this is a text file\n'.repeat(100)), 'NOTADB', /not an SQLite 3 database/);
  await refuse(Buffer.from('x'), 'NOTADB', /not an SQLite/);
  await refuse(Buffer.concat([Buffer.from('** This file contains an SQLite 2.1 database **'), Buffer.alloc(2000)]), 'OLD', /SQLite 2/);
  const good = fs.readFileSync(make('CREATE TABLE t(a); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n LIMIT 5000) INSERT INTO t SELECT i FROM n;'));
  await refuse(good.subarray(0, good.length - 4096), 'CORRUPT', /cut short/);
  await refuse(good.subarray(0, 5000), 'CORRUPT', /cut short/);
  const newer = Buffer.from(good); newer[19] = 3;
  await refuse(newer, 'NEWER', /newer/);
  // An empty file is a valid, empty database.
  const db = await open(write(Buffer.alloc(0)));
  assert.equal((await db.view()).tables.length, 0);
  await db.close();
});

test('rows before a damaged page are shown together with the reason', async () => {
  const f = make('PRAGMA page_size=1024; CREATE TABLE t(a, b); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n LIMIT 3000) INSERT INTO t SELECT i, \'some text here\' FROM n;');
  const b = fs.readFileSync(f);
  const page = Number(spawnSync('/usr/bin/sqlite3', [f, "SELECT pageno FROM dbstat WHERE name='t' AND pagetype='leaf' ORDER BY path LIMIT 1 OFFSET 20"], { encoding: 'utf8' }).stdout || 24);
  b.fill(0xff, (page - 1) * 1024, page * 1024);
  fs.writeFileSync(f, b);
  const db = await open(f);
  const view = await db.view();
  const p = await view.page('t', { first: true }, 5000);
  assert.ok(p.entries.length > 100 && p.entries.length < 3000);
  assert.match(p.error, /damaged/);
  const s = await view.session('t', { filter: { column: 0, op: '>', value: '0' } }).page(0, 5000);
  assert.equal(s.entries.length, p.entries.length);
  assert.match(s.error, /damaged/);
  await assert.rejects(view.session('t', { sort: { column: 0, desc: false } }).page(0, 10), /damaged/);
  await assert.rejects(view.count('t'), /damaged/);
  await db.close();
});

test('symbolic links: the log beside the real file is found', async () => {
  const file = fresh();
  python(`import shutil
c = sqlite3.connect(sys.argv[1] + '.w', isolation_level=None); c.execute('PRAGMA journal_mode=WAL'); c.execute('CREATE TABLE t(a)'); c.execute('INSERT INTO t VALUES(42)')
shutil.copyfile(sys.argv[1] + '.w', sys.argv[1]); shutil.copyfile(sys.argv[1] + '.w-wal', sys.argv[1] + '-wal')`, file);
  const dir = fs.mkdtempSync(path.join(path.dirname(file), 'link-')), link = path.join(dir, 'l.db');
  fs.symlinkSync(file, link);
  const db = await open(link);
  assert.deepEqual(await rows(db, 't'), [[42n]]);
  await db.close();
});
