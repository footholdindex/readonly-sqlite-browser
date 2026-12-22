'use strict';
// Reads the databases made by make_random.py and compares every value with what SQLite read.
//   node test/compare.js <dir>
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { LocalFiles } = require('../src/files');
const { Database, Missing } = require('../src/database');
const { Part } = require('../src/record');

function enc(v) {
  if (v === null) return null;
  if (typeof v === 'bigint') return ['i', String(v)];
  if (typeof v === 'number') { const b = Buffer.alloc(8); b.writeDoubleBE(v); return ['r', b.toString('hex')]; }
  if (typeof v === 'string') return ['t', Buffer.from(v).toString('hex')];
  if (Buffer.isBuffer(v)) return ['b', v.toString('hex')];
  if (v instanceof Missing) return ['missing', v.reason];
  if (v instanceof Part && v.kind === 'text' && !v.cut && v.encoding === 'utf8') return ['t', v.bytes.toString('hex')];
  if (v instanceof Part) return ['part', v.kind, v.bytes.toString('hex')];
}
const same = (a, b) => a === b || (!!a && !!b && a[0] === b[0] && a[1] === b[1]);
const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

async function compare(file, seen, expected = file.replace(/\.db$/, '.json')) {
  const want = JSON.parse(fs.readFileSync(expected, 'utf8'));
  const around = () => fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(path.basename(file))).sort().map((n) => [n, hash(path.join(path.dirname(file), n))]).join();
  const before = around();
  const db = new Database(await LocalFiles.open(file));
  const bad = (m) => { throw new Error(`${file}: ${m}`); };
  try {
    for (const [name, t] of Object.entries(want.tables)) {
      await db.read(async (view) => {
        const def = await view.readable(name);
        if (def.problem) bad(`${name}: ${def.problem} ${def.sql}`);
        const cols = def.columns.map((c) => [c.name, c.pk, c.generated]);
        const expect = t.columns.map((c) => [c[0], c[2], c[3]]);
        if (JSON.stringify(cols) !== JSON.stringify(expect)) bad(`${name}: columns ${JSON.stringify(cols)} not ${JSON.stringify(expect)}\n${def.sql}`);
        if (!!def.withoutRowid !== t.without) bad(`${name}: WITHOUT ROWID`);
        const row = async (e, k, what) => {
          if (t.ids && String(e.rowid) !== t.ids[k]) bad(`${name}: ${what} row ${k} has id ${e.rowid}, not ${t.ids[k]}`);
          for (let c = 0; c < cols.length; c++) {
            const v = await view.cell(def, c, e);
            if (cols[c][2] === 'virtual') { if (!(v instanceof Missing)) bad('virtual column shown'); seen.virtual++; continue; }
            if (v instanceof Part && v.encoding !== 'utf8' && v.invalid) { if (t.rows[k][c][0] !== 't') bad('not a text'); seen.badUtf16++; continue; }
            if (!same(enc(v), t.rows[k][c])) bad(`${name}: ${what} row ${k} column ${cols[c][0]} is ${JSON.stringify(enc(v))}, not ${JSON.stringify(t.rows[k][c])}\n${def.sql}`);
            const layout = e.layoutSync();
            const quick = layout && view.cellSync(def, c, e, layout);
            if (quick !== undefined && !same(enc(quick), t.rows[k][c])) bad(`${name}: quick read differs in ${cols[c][0]}`);
            seen.values++;
          }
        };
        const size = [1, 7, 50, 500][seen.files % 4];
        // Forward from the start.
        let k = 0;
        for (let p = await view.page(name, { first: true }, size); ; p = await view.page(name, { after: true }, size)) {
          for (let i = 0; i < p.entries.length; i++) { if (p.numbers[i] !== k) bad('row number'); await row(p.entries[i], k++, 'forward'); }
          if (p.after !== k < t.rows.length) bad(`${name}: "next" is wrong at ${k}`);
          if (!p.after) break;
        }
        if (k !== t.rows.length) bad(`${name}: ${k} rows, not ${t.rows.length}`);
        // Backward from the end.
        k = t.rows.length;
        for (let p = await view.page(name, { last: true }, size); p.entries.length; p = await view.page(name, { before: true }, size)) {
          if (p.entries.length < size && k > p.entries.length) bad(`${name}: short page going back`);
          const from = Math.max(0, k - size);
          if (!p.before && p.numbers[0] !== 0) bad('first page not numbered');
          for (let i = 0; i < p.entries.length; i++) await row(p.entries[i], from + i, 'backward');
          k = from;
          if (!p.before) break;
        }
        if (k !== 0 && t.rows.length) bad(`${name}: going back stopped at ${k}`);
        if (await view.count(name) !== t.rows.length) bad(`${name}: count`);
        // Jumps to a row number and to a row id.
        for (let j = 0; j < 12 && t.rows.length; j++) {
          const n = Math.floor(Math.random() * t.rows.length);
          const p = await view.page(name, { number: n }, 3);
          if (p.numbers[0] !== n) bad('jump number');
          await row(p.entries[0], n, 'jump');
          if (p.entries[1]) await row(p.entries[1], n + 1, 'jump');
          if (t.ids) {
            const id = BigInt(t.ids[n]);
            const q = await view.page(name, { rowid: id }, 3);
            await row(q.entries[0], n, 'row id');
            if (q.before !== n > 0) bad('row id: before');
            const gap = await view.page(name, { rowid: id + 1n > 2n ** 63n - 1n ? id : id + 1n }, 1);
            if (n + 1 < t.rows.length) await row(gap.entries[0], n + 1, 'next row id');
          }
        }
        for (const [c, order] of t.sorts || []) {
          for (const desc of [false, true]) {
            const s = view.session(name, { sort: { column: c, desc } });
            const p = await s.page(0, order.length + 5);
            const ids = p.entries.map((e) => String(e.rowid)), expect2 = (desc ? [...order].reverse() : order).map((i) => t.ids[i]);
            if (s.notes.has('long')) { seen.long++; continue; }
            if (JSON.stringify(ids) !== JSON.stringify(expect2)) {
              const at = ids.findIndex((x, i) => x !== expect2[i]);
              bad(`${name}: sort by ${cols[c][0]} desc=${desc} via=${s.via} differs at ${at} ${ids[at]} ${expect2[at]} of ${ids.length}\n${def.sql}\n${def.indexes.map((x) => x.sql)}`);
            }
            seen.sorts++;
            if (s.via) seen.viaIndex++;
          }
        }
        for (const [c, op, value, order] of t.filters || []) {
          const s = view.session(name, { filter: { column: c, op, value } });
          const ids = [];
          for (let from = 0; ; from += 40) {
            const p = await s.page(from, 40);
            ids.push(...p.entries.map((e) => String(e.rowid)));
            if (!p.after) break;
          }
          if (JSON.stringify(ids) !== JSON.stringify(order.map((i) => t.ids[i]))) bad(`${name}: filter ${cols[c][0]} ${op} ${JSON.stringify(value)} finds ${ids.length}, not ${order.length}\n${def.sql}`);
          // Filter and sort together.
          const both = await view.session(name, { filter: { column: c, op, value }, sort: { column: c, desc: true } }).page(0, 1e5);
          if (both.total !== order.length || both.entries.length !== order.length) bad('filter with sort');
          seen.filters++;
        }
        seen.tables++;
      });
    }
  } finally { await db.close(); }
  if (around() !== before) bad('the files changed');
  seen.files++;
  if (want.wal) seen.wal++;
}

module.exports = { compare, enc, same };

if (require.main === module) {
  (async () => {
    const dir = process.argv[2];
    const seen = { files: 0, tables: 0, values: 0, virtual: 0, wal: 0, sorts: 0, viaIndex: 0, filters: 0, long: 0, badUtf16: 0 };
    let failed = 0;
    for (const f of fs.readdirSync(dir).filter((n) => /^\d+\.db$/.test(n)).sort((a, b) => parseInt(a) - parseInt(b))) {
      try { await compare(path.join(dir, f), seen); } catch (e) { failed++; if (failed <= 8) console.log((e.stack || String(e)).slice(0, 1500), '\n'); }
    }
    console.log(JSON.stringify({ failed, ...seen }));
    process.exitCode = failed ? 1 : 0;
  })();
}
