'use strict';
// Compares databases that other programs made with what SQLite reads from them.
//   node test/strangers.js <file with one path per line>
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compare } = require('./compare');

(async () => {
  const seen = { files: 0, tables: 0, values: 0, virtual: 0, wal: 0, sorts: 0, viaIndex: 0, filters: 0, long: 0, badUtf16: 0 };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'strangers-'));
  let failed = 0;
  try {
    for (const original of fs.readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean)) {
      // SQLite only takes a -wal file into account when it may write beside the database: use a copy.
      const live = fs.existsSync(original + '-wal');
      const file = live ? path.join(tmp, 'copy.db') : original;
      if (live) for (const s of ['', '-wal']) fs.copyFileSync(original + s, file + s);
      if (live) seen.wal++;
      const out = path.join(tmp, 'expected.json');
      const py = spawnSync('python3', [path.join(__dirname, 'expect.py'), file, out, ...(live ? ['live'] : [])], { encoding: 'utf8' });
      if (py.stdout) process.stdout.write(py.stdout);
      if (py.status) { console.log('not compared:', file, py.stderr.trim().split('\n').pop()); continue; }
      try { await compare(file, seen, out); } catch (e) { failed++; console.log('FAILED', original, String(e.message).slice(0, 600)); }
      if (live) for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  console.log(JSON.stringify({ failed, ...seen }));
  process.exitCode = failed ? 1 : 0;
})();
