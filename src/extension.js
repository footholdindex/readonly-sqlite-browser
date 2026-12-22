'use strict';
// VS Code entry point: a read-only custom editor for SQLite databases.

const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const { LocalFiles, MemoryFiles } = require('./files');
const { Database } = require('./database');
const { createHost } = require('./host');
const { buildHtml, makeNonce } = require('./html');

const VIEW_TYPE = 'readonlySqliteBrowser.database';
const REMOTE_LIMIT = 256 * 1024 * 1024;
const trace = [];                        // message names only; lets the check in a real VS Code see that page and host talk
let owners = 0;

// One database, shared by all editors that show it.
class DatabaseDocument {
  constructor(uri) {
    this.uri = uri;
    this.listeners = new Set();
  }

  open() {
    return (this.db ??= (async () => new Database(this.uri.scheme === 'file' ? await LocalFiles.open(this.uri.fsPath) : await this.download()))()
      .catch((e) => { this.db = null; throw e; }));
  }

  // Remote file systems without partial reads: the file has to be fetched as a whole.
  async download() {
    const stat = await vscode.workspace.fs.stat(this.uri);
    if (stat.size > REMOTE_LIMIT) throw new Error('This file system hands out only whole files, and this one is over 256 MB. Copy it to a local folder and open it there.');
    const get = async (suffix) => {
      try { return Buffer.from(await vscode.workspace.fs.readFile(this.uri.with({ path: this.uri.path + suffix }))); } catch (e) { if (!suffix) throw e; return undefined; }
    };
    return new MemoryFiles({ db: await get(''), wal: await get('-wal'), journal: await get('-journal') });
  }

  listen(f) {
    if (!this.listeners.size) this.watch();
    this.listeners.add(f);
    return () => this.listeners.delete(f);
  }

  watch() {
    let timer = null;
    const changed = () => {
      // Busy programs write many times a second. Look at most twice a second.
      timer ??= setTimeout(async () => {
        timer = null;
        if (this.uri.scheme !== 'file') this.db = null;
        for (const f of this.listeners) f();
      }, 500);
    };
    const dir = vscode.Uri.joinPath(this.uri, '..');
    const base = path.posix.basename(this.uri.path).replace(/[[\]{}*?!]/g, '?');
    this.watchers = ['', '-wal', '-journal'].map((s) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(dir, base + s));
      w.onDidChange(changed); w.onDidCreate(changed); w.onDidDelete(changed);
      return w;
    });
    this.stop = () => { clearTimeout(timer); for (const w of this.watchers) w.dispose(); };
  }

  dispose() {
    this.stop?.();
    this.listeners.clear();
    this.db?.then((db) => db.close(), () => {});
  }
}

// Never let a save land on the database or the files SQLite keeps beside it.
async function isDatabaseFile(document, target) {
  if (target.scheme !== 'file' || document.uri.scheme !== 'file') return target.toString() === document.uri.toString();
  const id = (p) => fs.promises.stat(p).then((s) => `${s.dev}:${s.ino}`, () => null);
  const to = await id(target.fsPath);
  const real = await fs.promises.realpath(document.uri.fsPath).catch(() => document.uri.fsPath);
  const own = ['', '-wal', '-shm', '-journal'].map((s) => real + s);
  if (own.some((p) => p.toLowerCase() === target.fsPath.toLowerCase())) return true;
  return to !== null && (await Promise.all(own.map(id))).includes(to);
}

class Provider {
  constructor(context) { this.context = context; }

  openCustomDocument(uri) { return new DatabaseDocument(uri); }

  async resolveCustomEditor(document, panel) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const { webview } = panel;
    webview.options = { enableScripts: true, localResourceRoots: [media] };
    const owner = `editor ${++owners}`;
    const name = path.posix.basename(document.uri.path);
    let closed = false, host = null, source = null;
    const post = (m) => {
      if (closed) return;
      trace.push(`out:${m.type}${m.type === 'error' ? ':' + m.code : ''}`);
      if (trace.length > 400) trace.shift();
      webview.postMessage(m);
    };
    const ui = {
      post,
      copy: (text) => vscode.env.clipboard.writeText(text),
      async save(suggested, data) {
        const folder = document.uri.scheme === 'file' ? vscode.Uri.joinPath(document.uri, '..') : vscode.workspace.workspaceFolders?.[0]?.uri;
        const target = await vscode.window.showSaveDialog({ defaultUri: folder && vscode.Uri.joinPath(folder, suggested), title: 'Save' });
        if (!target) return null;
        if (await isDatabaseFile(document, target)) throw new Error('That is the open database itself. Choose another name.');
        await vscode.workspace.fs.writeFile(target, data);
        return path.posix.basename(target.path);
      },
    };
    const ready = async () => {
      const db = await document.open();
      if (source !== db) { host?.dispose(); source = db; host = createHost({ db, name, ui, owner }); }
      return host;
    };
    const unlisten = document.listen(async () => {
      if (document.uri.scheme !== 'file') return post({ type: 'reopen' });
      if (panel.visible) host?.changed();
    });
    panel.onDidChangeViewState(() => { if (panel.visible) host?.changed(); });
    webview.onDidReceiveMessage(async (m) => {
      trace.push('in:' + m?.type);
      if (m?.type === 'reopenWith') return vscode.commands.executeCommand('workbench.action.reopenWithEditor');
      try { await (await ready()).handle(m); } catch (e) {
        const gone = e?.code === 'ENOENT';
        post({ type: 'error', id: m?.id, request: m?.type, code: e?.code || 'ERROR', message: gone ? 'The file no longer exists.' : String(e?.message || e) });
      }
    });
    panel.onDidDispose(() => { closed = true; unlisten(); host?.dispose(); });
    webview.html = buildHtml({
      cspSource: webview.cspSource, nonce: makeNonce(),
      cssUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css')).toString(),
      jsUri: webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js')).toString(),
    });
  }
}

async function openDatabase(uri) {
  if (!uri?.path) {
    // Any file: many programs give their databases no telling name.
    const picked = await vscode.window.showOpenDialog({ title: 'Open SQLite Database', canSelectMany: false });
    if (!picked?.length) return;
    uri = picked[0];
  }
  return vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand('readonlySqliteBrowser.open', openDatabase),
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new Provider(context), { supportsMultipleEditorsPerDocument: true, webviewOptions: { retainContextWhenHidden: false } }),
  );
  return { trace };
}

module.exports = { activate, deactivate() {}, isDatabaseFile };
