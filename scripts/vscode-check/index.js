'use strict';
// Runs inside VS Code: each file must open in our editor and its page must receive rows (or a refusal,
// when the name says "refuse"). A file whose name says "live" is then changed by sqlite3.
const vscode = require('vscode');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 75; i++) { if (f()) return true; await sleep(200); } return false; };
const hash = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const beside = (f) => fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith(path.basename(f))).join();

exports.run = async () => {
  const out = { ok: false, vscode: vscode.version, node: process.version, files: [] };
  try {
    const ext = vscode.extensions.all.find((e) => e.packageJSON?.name === 'readonly-sqlite-browser');
    const { trace } = await ext.activate();
    for (const file of process.env.SV_FILES.split(':')) {
      const uri = vscode.Uri.file(file), name = path.basename(file), before = [hash(file), beside(file)].join();
      trace.length = 0;
      await vscode.commands.executeCommand('vscode.open', uri, { preview: false });
      const want = name.includes('refuse') ? 'out:error:NOTADB' : 'out:rows';
      const rec = { name };
      out.files.push(rec);
      rec.answered = await until(() => trace.includes(want));
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      rec.editor = tab?.input?.viewType;
      rec.unchanged = [hash(file), beside(file)].join() === before;
      if (name.includes('live')) {
        trace.length = 0;
        execFileSync('/usr/bin/sqlite3', [file, 'INSERT INTO t VALUES(3)']);
        rec.followed = await until(() => trace.includes('out:db') && trace.includes('out:rows'));
      }
      rec.trace = trace.slice(0, 12).join(' ');
    }
    out.ok = out.files.every((r) => r.answered && r.unchanged && r.editor === 'readonlySqliteBrowser.database' && r.followed !== false);
  } catch (e) { out.error = String(e?.stack || e); }
  fs.writeFileSync(process.env.SV_OUT, JSON.stringify(out, null, 1));
  if (!out.ok) throw new Error('check failed');
};
