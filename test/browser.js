'use strict';
// The real page in headless Chromium, with the real host behind it. Needs Playwright on NODE_PATH.
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { LocalFiles } = require('../src/files');
const { Database } = require('../src/database');
const { createHost } = require('../src/host');
const { buildHtml } = require('../src/html');

const MEDIA = path.join(__dirname, '..', 'media');
const THEMES = {
  dark: { cls: 'vscode-dark', 'editor-background': '#1f1f1f', 'editor-foreground': '#cccccc', 'sideBar-background': '#181818', 'sideBar-foreground': '#cccccc', 'panel-border': '#2b2b2b', descriptionForeground: '#9d9d9d', focusBorder: '#0078d4', 'list-hoverBackground': '#2a2d2e', 'list-activeSelectionBackground': '#04395e', 'list-activeSelectionForeground': '#ffffff', 'input-background': '#313131', 'input-border': '#3c3c3c', 'input-foreground': '#cccccc', 'input-placeholderForeground': '#989898', 'button-background': '#0078d4', 'button-foreground': '#ffffff', 'button-hoverBackground': '#026ec1', 'editor-selectionBackground': '#264f78', 'debugTokenExpression-number': '#b5cea8', 'debugTokenExpression-name': '#c586c0', 'progressBar-background': '#0078d4', errorForeground: '#f85149', 'textLink-foreground': '#4daafc', 'editorLineNumber-foreground': '#6e7681', 'editorStickyScroll-background': '#1f1f1f' },
  light: { cls: 'vscode-light', 'editor-background': '#ffffff', 'editor-foreground': '#3b3b3b', 'sideBar-background': '#f8f8f8', 'sideBar-foreground': '#3b3b3b', 'panel-border': '#e5e5e5', descriptionForeground: '#3b3b3b', focusBorder: '#005fb8', 'list-hoverBackground': '#f2f2f2', 'list-activeSelectionBackground': '#e8e8e8', 'list-activeSelectionForeground': '#000000', 'input-background': '#ffffff', 'input-border': '#cecece', 'input-foreground': '#3b3b3b', 'input-placeholderForeground': '#767676', 'button-background': '#005fb8', 'button-foreground': '#ffffff', 'button-hoverBackground': '#0258a8', 'editor-selectionBackground': '#add6ff', 'debugTokenExpression-number': '#098658', 'debugTokenExpression-name': '#9b46b0', 'progressBar-background': '#005fb8', errorForeground: '#f85149', 'textLink-foreground': '#005fb8', 'editorLineNumber-foreground': '#6e7681', 'editorStickyScroll-background': '#ffffff' },
  contrast: { cls: 'vscode-high-contrast', 'editor-background': '#000000', 'editor-foreground': '#ffffff', 'sideBar-background': '#000000', 'sideBar-foreground': '#ffffff', contrastBorder: '#6fc3df', contrastActiveBorder: '#f38518', descriptionForeground: '#ffffffb3', focusBorder: '#f38518', 'input-background': '#000000', 'input-foreground': '#ffffff', 'button-background': '#000000', 'button-foreground': '#ffffff', 'editor-selectionBackground': '#f3f518', 'editor-selectionForeground': '#000000', 'debugTokenExpression-number': '#89d185', 'debugTokenExpression-name': '#c586c0', 'progressBar-background': '#6fc3df', errorForeground: '#f48771', 'textLink-foreground': '#21a6ff', 'editorLineNumber-foreground': '#ffffff', 'list-activeSelectionBackground': '#000000', 'list-activeSelectionForeground': '#ffffff', 'list-hoverBackground': '#00000000' },
};

async function launch() { return chromium.launch(); }

async function show(browser, file, { theme = 'dark', width = 1280, height = 800, state = null } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  const got = { copied: null, saved: null, messages: [] };
  let host = null, db = null;
  const post = (m) => { got.messages.push(m); page.evaluate((x) => window.postMessage(x, '*'), m).catch(() => {}); };
  const ui = { post, copy: async (t) => { got.copied = t; }, save: async (name, data) => { got.saved = { name, data }; return name; } };
  await page.exposeFunction('toHost', async (m) => {
    try {
      if (!host) { db = new Database(await LocalFiles.open(file)); host = createHost({ db, name: path.basename(file), ui, owner: 'test' }); }
      await host.handle(m);
    } catch (e) { post({ type: 'error', id: m.id, request: m.type, code: e.code || 'ERROR', message: e.message }); }
  });
  const { cls, ...vars } = THEMES[theme];
  const css = `:root{${Object.entries(vars).map(([k, v]) => `--vscode-${k}:${v}`).join(';')};--vscode-font-family:-apple-system,"Segoe UI",sans-serif;--vscode-font-size:13px;--vscode-editor-font-family:Menlo,monospace;--vscode-editor-font-size:12px}`;
  await page.route('http://viewer.test/**', (route) => {
    const u = new URL(route.request().url()).pathname;
    if (u === '/') return route.fulfill({ contentType: 'text/html', body: buildHtml({ cspSource: "'self'", nonce: 'n', cssUri: '/main.css', jsUri: '/main.js', prelude: `document.body.className=${JSON.stringify(cls)};let st=${JSON.stringify(state)};window.acquireVsCodeApi=()=>({postMessage:m=>toHost(m),getState:()=>st,setState:x=>{st=x;window.savedState=x}})` }) });
    const text = fs.readFileSync(path.join(MEDIA, path.basename(u)), 'utf8');
    return route.fulfill({ contentType: u.endsWith('.css') ? 'text/css' : 'text/javascript', body: u.endsWith('.css') ? css + text : text });
  });
  await page.goto('http://viewer.test/');
  const idle = async () => { await page.waitForTimeout(60); await page.waitForFunction(() => document.querySelector('.work')?.hidden !== false, null, { timeout: 60000 }); await page.waitForTimeout(150); };
  return { page, got, errors, idle, host: () => host, db: () => db, close: async () => { host?.dispose(); await db?.close(); await context.close(); } };
}

module.exports = { launch, show, THEMES };
