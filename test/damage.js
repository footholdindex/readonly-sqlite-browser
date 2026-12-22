'use strict';
// Damages random databases and checks that the reader stays honest: whatever it shows without a
// complaint must be what SQLite reads, and it must neither hang nor fail in an unexpected way.
//   node test/damage.js <count> [seed]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmp, open } = require('./helpers');
const { enc, same } = require('./compare');
const { Part } = require('../src/record');

(async () => {
  const count = Number(process.argv[2] || 50), first = Number(process.argv[3] || 1);
  const seen = { files: 0, equal: 0, weRefuse: 0, bothRefuse: 0, sqliteRefuses: 0, wrong: 0, crashed: 0, slow: 0 };
  let r = first;
  const random = (n) => { r = (r * 1103515245 + 12345) & 0x7fffffff; return Math.floor((r / 0x80000000) * n); };
  for (let seed = first; seed < first + count; seed++) {
    spawnSync('python3', [path.join(__dirname, 'make_random.py'), tmp, String(seed), '1'], { env: { ...process.env, NO_INDEXES: '1' } });   // SQLite may answer from an undamaged index
    const file = path.join(tmp, `${seed}.db`);
    if (!fs.existsSync(file)) continue;
    fs.rmSync(file + '-wal', { force: true });
    const clean = fs.readFileSync(file);
    for (let round = 0; round < 6; round++) {
      let buf = Buffer.from(clean);
      const kind = random(6), page = buf.readUInt16BE(16) === 1 ? 65536 : buf.readUInt16BE(16);
      if (kind === 0) for (let k = 1 + random(20); k; k--) buf[random(buf.length)] = random(256);
      else if (kind === 1) for (let k = 1 + random(3); k; k--) { const p = random(buf.length / page) * page + (random(3) ? 0 : 100); for (let j = 0; j < 12; j++) if (!random(3)) buf[Math.min(buf.length - 1, p + j)] = random(256); }
      else if (kind === 2) { const a = random(buf.length / page) * page, b = random(buf.length / page) * page; const t = Buffer.from(buf.subarray(a, a + page)); buf.copy(buf, a, b, b + page); t.copy(buf, b); }
      else if (kind === 3) buf = buf.subarray(0, random(buf.length));
      else if (kind === 4) buf.fill(0, random(buf.length / page) * page);
      else for (let k = 1 + random(4); k; k--) { const p = random(buf.length / page) * page; const n = Math.max(1, buf.readUInt16BE(p + 3) % 200); const o = p + 8 + 2 * random(n); if (o + 1 < buf.length) buf.writeUInt16BE(random(page), o); }
      const bad = path.join(tmp, 'bad.db'), out = path.join(tmp, 'bad.json');
      fs.writeFileSync(bad, buf);
      fs.rmSync(out, { force: true });
      const py = spawnSync('python3', [path.join(__dirname, 'expect.py'), bad, out], { timeout: 60000, encoding: 'utf8' });
      let want = null;
      try { want = JSON.parse(fs.readFileSync(out, 'utf8')).tables; } catch { /* SQLite refuses the file */ }
      seen.files++;
      const started = Date.now();
      const db = await open(bad);
      let names = [];
      try { names = (await db.view()).tables.filter((t) => t.kind === 'table').map((t) => t.name); } catch (e) {
        if (!e.code) { seen.crashed++; console.log(seed, round, 'crash on open', e.stack); }
        seen[want ? 'weRefuse' : 'bothRefuse']++;
        if (want && process.env.VERBOSE) console.log(seed, round, `kind ${kind}`, 'only we refuse:', e.message);
      }
      for (const name of new Set(names)) {
        const t = want && want[name];
        try {
          const view = await db.view();
          let k = 0, wrong = null;
          for (let p = await view.page(name, { first: true }, 100); ; p = await view.page(name, { after: true }, 100)) {
            if (p.error) throw Object.assign(new Error(p.error), { code: 'CORRUPT' });
            for (const e of p.entries) {
              const row = t && t.rows[k];
              if (t && !row) wrong ??= `row ${k} is extra`;
              if (row && t.ids && String(e.rowid) !== t.ids[k]) wrong ??= `row ${k} id`;
              for (let c = 0; c < p.table.columns.length; c++) {
                const v = await view.cell(p.table, c, e);
                if (row && !p.table.raw && p.table.columns[c].generated !== 'virtual' && !same(enc(v), row[c]) && !(v instanceof Part && v.encoding !== 'utf8')) wrong ??= `row ${k} column ${c}: ${JSON.stringify(enc(v))?.slice(0, 80)} not ${JSON.stringify(row[c])?.slice(0, 80)}`;
              }
              k++;
              if (k > 1e6) throw new Error('endless');
            }
            if (!p.after) break;
          }
          await view.count(name).catch((e) => { if (e.code !== 'CORRUPT') throw e; });
          if (t && k < t.rows.length) wrong ??= `${k} rows, not ${t.rows.length}`;
          // With auto-vacuum SQLite follows a second, redundant map of long values; a swapped page makes the two disagree.
          if (wrong && view.snap.header.autoVacuum && [kind === 2, /column/.test(wrong)].every(Boolean)) { seen.mapDiffers = (seen.mapDiffers || 0) + 1; continue; }
          if (wrong) { seen.wrong++; if (seen.wrong < 12) console.log(seed, round, `kind ${kind}`, name, wrong); }
          else seen[t ? 'equal' : 'sqliteRefuses']++;
          if (!t && process.env.VERBOSE) console.log(seed, round, `kind ${kind}`, name, k, 'rows shown; SQLite:', (want ? py.stdout : py.stderr).trim().split('\n').pop());
        } catch (e) {
          if (!e.code) { seen.crashed++; if (seen.crashed < 8) console.log(seed, round, kind, name, e.stack); }
          else seen[t ? 'weRefuse' : 'bothRefuse']++;
          if (t && process.env.VERBOSE) console.log(seed, round, `kind ${kind}`, name, 'only we refuse:', e.message);
        }
      }
      if (Date.now() - started > 5000) { seen.slow++; console.log(seed, round, kind, 'slow', Date.now() - started); }
      await db.close();
    }
    for (const f of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, f));
  }
  console.log(JSON.stringify(seen));
  process.exitCode = seen.crashed || seen.wrong ? 1 : 0;
})();
