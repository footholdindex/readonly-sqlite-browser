'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const { LocalFiles } = require('../src/files');
const { Database } = require('../src/database');
const { enc } = require('./compare');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-viewer-test-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (ext = '.db') => path.join(tmp, `${process.pid}-${++n}${ext}`);

function python(code, ...args) {
  const r = spawnSync('python3', ['-c', 'import sys, os, sqlite3, json, time, signal\n' + code, ...args], { encoding: 'utf8', cwd: __dirname, maxBuffer: 1 << 28, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  if (r.status) throw new Error(r.stderr);
  return r.stdout;
}

// Runs SQL in a new database file with the sqlite3 command and returns the file's path.
function make(sql, file = fresh()) {
  const r = spawnSync('/usr/bin/sqlite3', ['-bail', file], { input: sql, encoding: 'utf8' });
  if (r.status || r.stderr) throw new Error(r.stderr);
  return file;
}

// A Python process that keeps running; say(line) sends a line and waits for one line back.
function partner(code, ...args) {
  const child = spawn('python3', ['-u', '-c', 'import sys, os, sqlite3, json, time\n' + code, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  const waiting = [];
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) waiting.shift()?.(buf.slice(0, i));
  });
  // A partner that dies must fail the test, not leave it waiting.
  let gone = false;
  child.once('exit', () => { gone = true; for (const r of waiting.splice(0)) r('(the other process ended)'); });
  const hear = () => new Promise((r) => { if (gone) r('(the other process ended)'); else waiting.push(r); });
  return { child, hear, say(line) { const h = hear(); child.stdin.write(line + '\n'); return h; }, end() { child.kill('SIGKILL'); return gone ? Promise.resolve() : new Promise((r) => child.once('exit', r)); } };
}

const open = async (file) => new Database(await LocalFiles.open(file));

// All rows of a table as typed values.
async function rows(db, name, size = 1000) {
  return db.read(async (view) => {
    const out = [];
    for (let p = await view.page(name, { first: true }, size); ; p = await view.page(name, { after: true }, size)) {
      if (p.error) throw new Error(p.error);
      for (const e of p.entries) {
        const row = [];
        for (let c = 0; c < p.table.columns.length; c++) row.push(await view.cell(p.table, c, e));
        out.push(row);
      }
      if (!p.after) return out;
    }
  });
}

module.exports = { tmp, fresh, python, make, partner, open, rows, enc };
