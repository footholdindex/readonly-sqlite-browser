'use strict';
// The page itself, in headless Chromium:  NODE_PATH=<playwright> node --test test/page.browser.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { launch, show } = require('./browser');
const { fresh, make, partner, python } = require('./helpers');

const demo = fresh();
spawnSync('python3', [path.join(__dirname, '..', 'scripts', 'make_demo.py'), demo, '120000']);
let browser;
test.before(async () => { browser = await launch(); });
test.after(() => browser.close());

async function on(file, options, work) {
  const v = await show(browser, file, options);
  v.cell = (r, c) => v.page.locator(`.v[data-r="${r}"][data-c="${c}"]`);
  v.text = (sel) => v.page.locator(sel).innerText();
  v.table = async (name) => { await v.page.locator('.item', { hasText: new RegExp(`^${name}[\\d,]*$`) }).click(); await v.idle(); };
  try { await v.page.waitForSelector('.r, .empty, .refused, .plan table'); await v.idle(); await work(v); assert.deepEqual(v.errors, []); } finally { await v.close(); }
}

test('opens on rows, pages to the end and back, and jumps to rows', () => on(demo, {}, async (v) => {
  await v.table('sensor_log');
  assert.equal(await v.text('.where'), 'Rows 1–500');
  await v.page.click('text="Next"'); await v.idle();
  assert.equal(await v.text('.where'), 'Rows 501–1,000');
  assert.equal(await v.cell(0, 0).innerText(), '501');
  await v.page.click('text="Last"'); await v.idle();
  assert.equal(await v.text('.where'), 'Last 500 rows');
  assert.ok(await v.page.locator('.pager button', { hasText: 'Next' }).isDisabled());
  await v.page.click('text="Previous"'); await v.idle();
  assert.equal(await v.cell(499, 0).innerText(), '119500');
  await v.page.click('text="Count rows"'); await v.idle();
  assert.equal(await v.text('.size'), '120,000 rows');
  await v.page.fill('.to', '77,001'); await v.page.keyboard.press('Enter'); await v.idle();
  assert.equal(await v.text('.where'), 'Rows 77,001–77,500 of 120,000');
  assert.equal(await v.cell(0, 0).innerText(), '77001');
  await v.page.selectOption('[aria-label="Go to"]', 'rowid');
  await v.page.fill('.to', '999999999'); await v.page.keyboard.press('Enter'); await v.idle();
  assert.match(await v.text('.say'), /no row with id/);
  await v.page.fill('.to', 'abc'); await v.page.keyboard.press('Enter');
  assert.match(await v.text('.say'), /whole number/);
}));

test('keyboard: moves over cells and across pages, selects, copies whole values', () => on(demo, {}, async (v) => {
  await v.table('plants');
  await v.cell(1, 5).click();
  await v.page.keyboard.press('Meta+c'); await v.page.waitForTimeout(100);
  assert.equal(JSON.parse(v.got.copied).hardy_to_celsius < 0, true);
  await v.cell(0, 1).click();
  await v.page.keyboard.press('Shift+ArrowRight'); await v.page.keyboard.press('Shift+ArrowDown'); await v.page.keyboard.press('Meta+Shift+c'); await v.page.waitForTimeout(100);
  assert.equal(v.got.copied, 'name\tprice\nLady fern\t7.5\nLavender\t4.25');
  await v.table('sensor_log');
  await v.cell(0, 0).click();
  await v.page.keyboard.press('Meta+ArrowDown'); await v.page.keyboard.press('ArrowDown'); await v.idle();
  assert.equal(await v.cell(0, 0).innerText(), '501');
  assert.equal(await v.page.getAttribute('.grid', 'aria-activedescendant'), 'c0-0');
  await v.page.keyboard.press('ArrowUp'); await v.idle();
  assert.equal(await v.page.getAttribute('.grid', 'aria-activedescendant'), 'c499-0');
}));

test('filter and sort: rows, counts, reversal and clearing', () => on(demo, {}, async (v) => {
  const ask = (sql) => python('print(json.dumps(sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchall()))', demo, sql);
  await v.table('orders');
  await v.page.selectOption('.col', { label: 'total' }); await v.page.selectOption('.op', '>'); await v.page.fill('.want', '700'); await v.page.keyboard.press('Enter'); await v.idle();
  const [[n]] = JSON.parse(ask('SELECT count(*) FROM orders WHERE total > 700'));
  assert.equal(await v.text('.where'), `Matches 1–${n} of ${n}`);
  await v.page.locator('.hc button', { hasText: 'total' }).click(); await v.idle();
  await v.page.locator('.hc button', { hasText: 'total' }).click(); await v.idle();
  const top = JSON.parse(ask('SELECT id FROM orders WHERE total > 700 ORDER BY total DESC, id DESC'));
  for (const r of [0, 1, 2, 5]) assert.equal(await v.cell(r, 0).innerText(), String(top[r][0]));
  assert.equal(await v.page.locator('[aria-sort="descending"]').count(), 1);
  await v.page.click('text="Clear"'); await v.idle();
  assert.match(await v.text('.where'), /^Rows 1–500 of 4,200/);
  await v.page.fill('.want', 'no such thing anywhere'); await v.page.selectOption('.col', '-1'); await v.page.selectOption('.op', 'contains'); await v.page.click('text="Filter"'); await v.idle();
  assert.match(await v.text('.empty'), /No matching rows/);
  await v.table('plants');
  await v.page.locator('.hc button', { hasText: 'name' }).click(); await v.idle();
  assert.match(await v.text('.say'), /index plants_by_name/);
}));

test('value panel: JSON keeps long numbers, pictures show, computed columns say so', () => on(demo, {}, async (v) => {
  await v.table('plants');
  await v.cell(0, 5).dblclick(); await v.idle();
  assert.match(await v.text('.full'), /\n {2}"barcode": 4006381333931000001\n/);
  await v.page.click('text="Show as stored"');
  assert.match(await v.text('.full'), /^\{"soil": \[/);
  await v.page.keyboard.press('Escape');
  assert.ok(await v.page.locator('.panel').isHidden());
  await v.page.keyboard.press('ArrowRight'); await v.page.keyboard.press('ArrowRight'); await v.page.keyboard.press('Enter'); await v.idle();
  assert.equal(await v.page.locator('.panel img').evaluate((i) => i.decode().then(() => i.naturalWidth)), 48);
  await v.page.click('text="Save to file"'); await v.page.waitForTimeout(100);
  assert.equal(v.got.saved.name, 'plants-photo.png');
  await v.table('order_items');
  assert.equal(await v.cell(0, 4).innerText(), 'computed, not stored');
  await v.cell(0, 4).click(); await v.idle();
  assert.match(await v.text('.full'), /quantity \* price/);
  await v.table('settings');
  await v.cell(3, 1).click(); await v.idle();
  assert.equal(await v.text('.full'), '90071992547409931');
  await v.page.click('text="Filter by this"'); await v.idle();
  assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
}));

test('CSV of the shown rows reads back as the same values', () => on(demo, {}, async (v) => {
  await v.table('customers');
  await v.page.click('text="Export CSV"'); await v.page.waitForTimeout(300);
  assert.equal(v.got.saved.name, 'customers.csv');
  const f = fresh('.csv');
  fs.writeFileSync(f, v.got.saved.data);
  assert.equal(python(`import csv
got = list(csv.reader(open(sys.argv[1], encoding='utf-8', newline='')))
want = [['' if x is None else str(x) for x in r] for r in sqlite3.connect(sys.argv[2]).execute('SELECT * FROM customers LIMIT 500')]
print(got[0], got[1:] == want)`, f, demo).trim(), "['id', 'name', 'city', 'joined', 'note'] True");
  assert.match(v.got.saved.data.toString(), /,""\r\n/);
}));

test('views and virtual tables say what they are; hostile names and values stay text', async () => {
  await on(demo, {}, async (v) => {
    await v.page.click('.item:has-text("unpaid")'); await v.idle();
    assert.match(await v.text('.plan'), /does not run SQL/);
    await v.page.click('text="Rows"');
    assert.match(await v.text('.empty'), /Views are not run here/);
  });
  const f = make(`CREATE TABLE "<img src=x onerror=alert(1)>"("<b>x</b>" TEXT, y); INSERT INTO "<img src=x onerror=alert(1)>" VALUES('<script>alert(1)</script>', 'a' || char(10) || 'b' || char(8238) || 'c');`);
  await on(f, {}, async (v) => {
    assert.equal(await v.text('h1'), '<img src=x onerror=alert(1)>');
    assert.equal(await v.cell(0, 1).innerText(), '<script>alert(1)</script>');
    assert.equal(await v.cell(0, 2).innerText(), 'a↵b\\u202ec');
    assert.equal(await v.page.locator('.r script, .side img').count(), 0);
  });
});

test('follows a database another program is changing', async () => {
  const f = fresh();
  const p = partner(`c = sqlite3.connect(sys.argv[1], isolation_level=None); c.execute('PRAGMA journal_mode=WAL')
c.execute('CREATE TABLE t(a)'); c.execute('INSERT INTO t VALUES(1)'); print('ready')
for l in sys.stdin: c.execute(l); print('ok')`, f);
  try {
    await p.hear();
    await on(f, {}, async (v) => {
      assert.equal(await v.text('.size'), '1 row');
      await p.say('INSERT INTO t VALUES(2)');
      await v.host().changed(); await v.idle();
      assert.equal(await v.text('.size'), '2 rows');
      assert.equal(await v.cell(1, 1).innerText(), '2');
      await p.say('CREATE TABLE u(b)');
      await v.host().changed(); await v.idle();
      assert.equal(await v.page.locator('.item', { hasText: /^u/ }).count(), 1);
      await p.say('DROP TABLE t');
      await v.host().changed(); await v.idle();
      assert.equal(await v.text('h1'), 'u');
    });
  } finally { await p.end(); }
});

test('refuses other files with a reason, and an empty database says so', async () => {
  const f = fresh(); fs.writeFileSync(f, 'plain text '.repeat(500));
  await on(f, {}, async (v) => assert.match(await v.text('.refused'), /does not start with/));
  const e = fresh(); fs.writeFileSync(e, '');
  await on(e, {}, async (v) => assert.match(await v.text('.main .empty'), /database is empty/));
});

test('comes back to the same table and place', () => on(demo, { state: { table: 'sensor_log', tab: 'rows', at: { number: 1000, rowid: '1001' } } }, async (v) => {
  assert.equal(await v.text('h1'), 'sensor_log');
  assert.equal(await v.cell(0, 0).innerText(), '1001');
}));

test('a table with 2,000 columns stays usable', async () => {
  const cols = Array.from({ length: 1900 }, (_, i) => `c${i}`);
  const f = make(`CREATE TABLE w(${cols.join(',')}); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n LIMIT 50) INSERT INTO w(c0, c1899) SELECT i, i * 2 FROM n;`);
  await on(f, {}, async (v) => {
    await v.cell(3, 0).click();
    await v.page.keyboard.press('End'); await v.idle();
    assert.equal(await v.cell(3, 1900).innerText(), '8');
    assert.ok(await v.page.locator('.v').count() < 3000);
  });
});

// A database and a program that rewrites every row of it without a pause, until told to stop.
const NONSTOP = `c = sqlite3.connect(sys.argv[1], isolation_level=None); c.execute('PRAGMA synchronous=OFF')
n = 0; end = time.time() + 60
print('ready')
import threading
stop = []; threading.Thread(target=lambda: (sys.stdin.readline(), stop.append(1)), daemon=True).start()
while not stop and time.time() < end:
    n += 1; c.execute('UPDATE t SET n = ?', (n,))
print(n)`;
function busyFile() {
  const f = fresh();
  python(`c = sqlite3.connect(sys.argv[1]); c.execute('CREATE TABLE t(id INTEGER PRIMARY KEY, n INT, name TEXT, pad TEXT)')
c.executemany('INSERT INTO t(n, name, pad) VALUES(0, ?, ?)', [('maple' if i % 100 == 7 else 'other', 'x' * 3000) for i in range(3000)])
c.execute('CREATE TABLE u(a, b)'); c.executemany('INSERT INTO u VALUES(?, ?)', [(i, 'row of u') for i in range(5)]); c.commit()`, f);
  return f;
}
const says = (v, text) => v.page.locator('.note', { hasText: text }).waitFor({ timeout: 45000 });
const quiet = (v) => v.page.locator('.note').waitFor({ state: 'hidden', timeout: 20000 });
const footSays = (v, text) => v.page.waitForFunction((t) => document.querySelector('.where')?.innerText === t, text, { timeout: 20000 });

test('a program that never stops writing: rows stay, a note appears, and it catches up by itself', async () => {
  const f = busyFile();
  await on(f, {}, async (v) => {
    const p = partner(NONSTOP, f);
    try {
      await p.hear();
      // The file watcher of VS Code would call this over and over.
      const watcher = setInterval(() => v.host().changed(), 500);
      await says(v, 'Another program is writing');
      assert.equal(await v.page.locator('.refused').count(), 0);
      assert.equal(await v.cell(0, 0).innerText(), '1');
      assert.match(await v.text('.where'), /^Rows 1–500/);
      clearInterval(watcher);
      const last = await p.say('stop');
      await v.page.waitForFunction((n) => document.querySelector('.v[data-r="0"][data-c="1"]')?.innerText === n, last, { timeout: 20000 });
      await quiet(v);
      assert.equal(await v.page.locator('.refused').count(), 0);
    } finally { await p.end(); }
  });
});

test('a filter asked for while another program writes: old rows keep their own label, the answer follows', async () => {
  const f = busyFile();
  await on(f, {}, async (v) => {
    const p = partner(NONSTOP, f);
    try {
      await p.hear();
      const watcher = setInterval(() => v.host().changed(), 500);
      await v.page.fill('.want', 'maple'); await v.page.click('text="Filter"');
      await says(v, 'Showing the rows from before your filter');
      assert.match(await v.text('.where'), /^Rows 1–500/);
      assert.equal(await v.cell(0, 2).innerText(), 'other');
      assert.equal(await v.page.inputValue('.want'), 'maple');
      clearInterval(watcher);
      await p.say('stop');
      await footSays(v, 'Matches 1–30 of 30');
      await quiet(v);
      assert.equal(await v.cell(0, 2).innerText(), 'maple');
    } finally { await p.end(); }
  });
});

// The file cannot be read from here on; the returned function changes it and lets it be read again.
function busy(v, f) {
  const db = v.db(), view = db.view;
  db.view = async () => { throw Object.assign(new Error('Another program keeps writing.'), { code: 'BUSY' }); };
  return (sql = 'UPDATE t SET n = 42') => { python('c = sqlite3.connect(sys.argv[1]); c.execute(sys.argv[2]); c.commit()', f, sql); db.view = view; };
}

test('a sort asked for while the file is busy', async () => {
  const f = busyFile();
  await on(f, {}, async (v) => {
    const free = busy(v, f);
    await v.page.locator('.hc button', { hasText: 'name' }).click();
    await says(v, 'Showing the rows from before your sorting');
    assert.equal(await v.page.locator('[aria-sort="ascending"]').count(), 0);
    assert.match(await v.text('.where'), /^Rows 1–500/);
    await v.page.waitForTimeout(3500);             // two failed tries later
    await says(v, 'Showing the rows from before your sorting');
    free();
    await v.page.locator('[aria-sort="ascending"]').waitFor({ timeout: 10000 });
    await quiet(v);
    assert.equal(await v.cell(0, 2).innerText(), 'maple');
    assert.equal(await v.cell(0, 1).innerText(), '42');
  });
});

test('another table chosen while the file is busy', async () => {
  const f = busyFile();
  await on(f, {}, async (v) => {
    const free = busy(v, f);
    await v.page.locator('.item', { hasText: /^u/ }).click();
    await says(v, 'Another program is writing');
    assert.equal(await v.text('h1'), 'u');
    assert.equal(await v.page.locator('.r').count(), 0);   // no rows of t under the name of u
    assert.match(await v.text('.grid .empty'), /Not read yet/);
    free();
    await footSays(v, 'Rows 1–5 of 5');
    await quiet(v);
    assert.equal(await v.cell(0, 2).innerText(), 'row of u');
  });
});

test('a page on Structure while the file is busy: kept, and read when it was not there yet', async () => {
  const f = busyFile();
  await on(f, { state: { table: 't', tab: 'plan' } }, async (v) => {
    const free = busy(v, f);
    await v.host().changed();
    await says(v, 'This structure is from a moment ago');
    assert.equal(await v.page.locator('.refused').count(), 0);
    assert.match(await v.text('.plan'), /Columns \(4\)/);
    await v.page.locator('.item', { hasText: /^u/ }).click();
    await v.page.locator('.plan .empty', { hasText: 'Not read yet' }).waitFor();
    free('ALTER TABLE u ADD COLUMN late');
    await v.page.locator('.plan', { hasText: 'Columns (3)' }).waitFor({ timeout: 10000 });
    await quiet(v);
    await v.page.click('text="Rows"');
    await footSays(v, 'Rows 1–5 of 5');
  });
});

test('Next and Previous clicked while the file is busy', async () => {
  const f = busyFile();
  await on(f, {}, async (v) => {
    let free = busy(v, f);
    await v.page.click('text="Next"');
    await says(v, 'Showing the rows from before you moved on');
    assert.equal(await v.cell(0, 0).innerText(), '1');
    free();
    await v.page.locator('.v[data-r="0"][data-c="0"]', { hasText: /^501$/ }).waitFor({ timeout: 10000 });
    await quiet(v);
    assert.match(await v.text('.where'), /^Rows 501–1,000/);
    assert.equal(await v.cell(0, 1).innerText(), '42');
    // Further on, where the place is found by row id.
    await v.page.click('text="Next"'); await v.idle();
    free = busy(v, f);
    await v.page.click('text="Next"');
    await says(v, 'before you moved on');
    free('UPDATE t SET n = 43');
    await v.page.locator('.v[data-r="0"][data-c="0"]', { hasText: /^1501$/ }).waitFor({ timeout: 10000 });
    await quiet(v);
    free = busy(v, f);
    await v.page.click('text="Previous"');
    await says(v, 'before you moved on');
    free('UPDATE t SET n = 44');
    await footSays(v, '500 rows from id 1001');        // Previous lands on the last row of its page
    await quiet(v);
    assert.equal(await v.cell(499, 0).innerText(), '1500');
    assert.equal(await v.cell(499, 1).innerText(), '44');
  });
});

test('Next and Previous while busy in a table without row ids', async () => {
  const f = make('CREATE TABLE t(k INTEGER PRIMARY KEY, n) WITHOUT ROWID; WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM i LIMIT 2200) INSERT INTO t SELECT x, 0 FROM i;');
  await on(f, {}, async (v) => {
    let n = 0;
    for (const [button, where] of [['Next', '501–1,000'], ['Next', '1,001–1,500'], ['Previous', '501–1,000']]) {
      const free = busy(v, f);
      await v.page.click(`text="${button}"`);
      await says(v, 'before you moved on');
      free(`UPDATE t SET n = ${++n}`);
      await footSays(v, `Rows ${where} of 2,200`);
      await quiet(v);
      assert.equal(await v.page.locator('.v.on').innerText(), button === 'Next' ? where.split('–')[0].replace(',', '') : '1000');
    }
  });
});

test('an error while an answer is drawn does not end the retries', async () => {
  const f = busyFile();
  const v = await show(browser, f);
  try {
    await v.page.waitForSelector('.r'); await v.idle();
    const free = busy(v, f);
    await v.page.locator('.hc button', { hasText: 'name' }).click();
    await says(v, 'before your sorting');
    await v.page.evaluate(() => { const real = Element.prototype.replaceChildren; let left = 3; Element.prototype.replaceChildren = function (...a) { if (this.className === 'sheet' && left-- > 0) throw new Error('planted'); return real.apply(this, a); }; });
    free();
    await v.page.locator('[aria-sort="ascending"]').waitFor({ timeout: 15000 });
    await quiet(v);
    assert.ok(v.errors.length && v.errors.every((e) => /planted/.test(e)), String(v.errors));
  } finally { await v.close(); }
});

test('a file that vanishes for a moment, and one that is busy from the start', async () => {
  const f = make('CREATE TABLE t(a); INSERT INTO t VALUES(1);');
  await on(f, {}, async (v) => {
    fs.renameSync(f, f + '.away');
    await v.host().changed();
    await says(v, 'not there at the moment');
    assert.equal(await v.cell(0, 1).innerText(), '1');
    fs.renameSync(f + '.away', f);
    await quiet(v);
    assert.equal(await v.cell(0, 1).innerText(), '1');
    // Busy when opened again: the message gives way by itself.
    const real = v.db().view;
    v.db().view = async () => { throw Object.assign(new Error('Another program keeps writing.'), { code: 'BUSY' }); };
    await v.page.reload();
    await v.page.waitForSelector('.refused', { timeout: 20000 });
    v.db().view = real;
    await v.page.waitForSelector('.r', { timeout: 20000 });
  });
});

// --- The table's definition changes while it is shown -------------------------------------------------
const COLUMNS = "id INTEGER PRIMARY KEY, word TEXT, num INT, tag TEXT";
const altered = (sql = '') => make(`CREATE TABLE t(${COLUMNS}); WITH RECURSIVE i(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM i LIMIT 1200) INSERT INTO t SELECT x, 'w' || (2000 - x), x * 7, 'tag ' || (x % 10) FROM i; ${sql}`);
const again = (cols, select) => `BEGIN; CREATE TABLE n(${cols}); INSERT INTO n SELECT ${select} FROM t; DROP TABLE t; ALTER TABLE n RENAME TO t; COMMIT;`;
const CHANGES = {
  dropped: 'ALTER TABLE t DROP COLUMN word;',
  renamed: 'ALTER TABLE t RENAME COLUMN word TO label;',
  reordered: again('tag TEXT, num INT, word TEXT, id INTEGER PRIMARY KEY', 'tag, num, word, id'),
  recreated: again('id INTEGER PRIMARY KEY, extra TEXT, NUM INT, other TEXT, tag TEXT', "id, '7919', num, word, tag"),
};
const heads = (v) => v.page.$$eval('.hc .nm > span:first-child', (a) => a.map((e) => e.textContent));
const menu = (v) => v.page.$$eval('.col option', (a) => a.map((e) => e.textContent).slice(1));
const filterBy = async (v, col, op, want) => { await v.page.selectOption('.col', { label: col }); await v.page.selectOption('.op', op); await v.page.fill('.want', want); await v.page.click('text="Filter"'); await v.idle(); };
const column = async (v, name) => { const c = (await heads(v)).findIndex((h) => h === name); return v.page.$$eval(`.v[data-c="${c}"]`, (a) => a.slice(0, 5).map((e) => e.textContent)); };
const ask = (f, sql) => JSON.parse(python('print(json.dumps([str(r[0]) for r in sqlite3.connect(sys.argv[1]).execute(sys.argv[2])]))', f, sql));
const names = (f) => ask(f, "SELECT name FROM pragma_table_info('t')");

for (const [how, change] of Object.entries(CHANGES)) {
  test(`columns ${how}: menu, filter, sort and export follow`, async () => {
    // Unfiltered: the menu is new, and a filter, a sort and a CSV file use the column that was chosen.
    let f = altered();
    await on(f, {}, async (v) => {
      make(change, f); await v.host().changed(); await v.idle();
      const cols = names(f), num = cols.find((c) => c.toLowerCase() === 'num');
      assert.deepEqual(await heads(v), cols);
      assert.deepEqual(await menu(v), cols);
      await filterBy(v, num, 'contains', '7919');
      assert.equal(await v.text('.where').catch(() => ''), ask(f, `SELECT count(*) FROM t WHERE num LIKE '%7919%'`)[0] === '0' ? 'No matches' : 'Matches 1–1 of 1');
      await filterBy(v, num, '=', '7917');
      assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
      assert.deepEqual(await column(v, num), ['7917']);
      await v.page.click('text="Clear"'); await v.idle();
      await v.page.locator('.hc button', { hasText: /^tag/ }).click(); await v.idle();
      assert.deepEqual(await column(v, 'id'), ask(f, 'SELECT id FROM t ORDER BY tag, id LIMIT 5'));
      await v.page.click('text="Export CSV"'); await v.page.waitForTimeout(300);
      const out = fresh('.csv'); fs.writeFileSync(out, v.got.saved.data);
      assert.equal(python(`import csv
got = list(csv.reader(open(sys.argv[1], encoding='utf-8', newline='')))
c = sqlite3.connect(sys.argv[2]).execute('SELECT * FROM t ORDER BY tag, id LIMIT 500')
print(got[0] == [d[0] for d in c.description], got[1:] == [[str(x) for x in r] for r in c])`, out, f).trim(), 'True True');
    });
    // A filter on one column and a sort by another are in place when the definition changes.
    f = altered();
    await on(f, {}, async (v) => {
      await filterBy(v, 'num', '>', '7000');
      await v.page.locator('.hc button', { hasText: /^word/ }).click(); await v.idle();
      make(change, f); await v.host().changed(); await v.idle();
      const kept = names(f).includes('word');
      assert.equal(await v.text('.where'), 'Matches 1–200 of 200');
      assert.equal(await v.page.locator('[aria-sort="ascending"]').count(), kept ? 1 : 0);
      assert.deepEqual(await column(v, 'id'), ask(f, `SELECT id FROM t WHERE num > 7000 ORDER BY ${kept ? 'word' : 'id'} LIMIT 5`));
      assert.match(await v.page.$eval('.col', (e) => e.selectedOptions[0].textContent), /^num$/i);
      if (kept) assert.ok(await v.page.locator('.note').isHidden());
      else assert.match(await v.text('.note'), /The column “word” is no longer in this table, so the rows are no longer sorted by it\./);
    });
    // A filter on the changed column itself.
    f = altered();
    await on(f, {}, async (v) => {
      await filterBy(v, 'word', '=', 'w1500');
      assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
      make(change, f); await v.host().changed(); await v.idle();
      if (names(f).includes('word')) return assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
      assert.match(await v.text('.where'), /^Rows 1–500/);
      assert.match(await v.text('.note'), /The column “word” is no longer in this table, so the filter on it was removed\./);
      assert.equal(await v.page.inputValue('.want'), '');
      assert.ok(await v.page.locator('text="Clear"').isHidden());
      make('UPDATE t SET num = 1 WHERE id = 1;', f); await v.host().changed(); await v.idle();
      assert.match(await v.text('.note'), /filter on it was removed/);      // still there after an ordinary change
      await v.page.click('text="Next"'); await v.idle();
      assert.ok(await v.page.locator('.note').isHidden());
    });
  });
}

test('before the page hears of new columns: a filter goes by name, a copy or export is not made from old places', async () => {
  const f = altered();
  await on(f, {}, async (v) => {
    make(CHANGES.dropped, f);
    await v.page.click('text="Export CSV"');
    await v.page.waitForFunction(() => /nothing was copied or saved/.test(document.querySelector('.say').textContent)); await v.idle();
    assert.equal(v.got.saved, null);
    assert.deepEqual(await heads(v), ['id', 'num', 'tag']);
    make(CHANGES.reordered.replace('word TEXT, id', 'id').replace('num, word, id', 'num, id'), f);
    await filterBy(v, 'num', '=', '7917');
    assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
    assert.deepEqual(await heads(v), ['tag', 'num', 'id']);
    await v.page.click('text="Clear"'); await v.idle();
    await v.page.selectOption('.col', { label: 'tag' }); await v.page.fill('.want', 'tag 3');
    make('ALTER TABLE t DROP COLUMN tag;', f);
    await v.page.click('text="Filter"'); await v.idle();
    assert.match(await v.text('.note'), /“tag” is no longer in this table, so the filter/);
    assert.match(await v.text('.where'), /^Rows 1–500/);
  });
});

test('the open value, the selected cell and set widths stay with their column', async () => {
  const f = altered();
  const widths = { t: { word: 177, num: 91 } };
  await on(f, { state: { table: 't', tab: 'rows', widths } }, async (v) => {
    await v.cell(4, 2).dblclick(); await v.idle();
    assert.equal(await v.text('.panel h2'), 'num');
    assert.equal(await v.text('.full'), '35');
    make(`${CHANGES.reordered} DELETE FROM t WHERE id = 2;`, f); await v.host().changed(); await v.idle();
    assert.equal(await v.text('.panel h2'), 'num');
    assert.equal(await v.text('.full'), '35');
    assert.equal(await v.page.getAttribute('.grid', 'aria-activedescendant'), 'c3-1');
    const width = async (name) => v.page.locator('.hc', { hasText: new RegExp(`^${name}`) }).evaluate((e) => e.style.width);
    assert.equal(await width('num'), '91px'); assert.equal(await width('word'), '177px');
    make('ALTER TABLE t DROP COLUMN num;', f); await v.host().changed(); await v.idle();
    assert.notEqual(await v.text('.panel h2'), 'num');
    assert.notEqual(await v.text('.full'), '35');
  });
});

test('names that differ by case, names that mean something in JavaScript, and lost row ids', async () => {
  let f = altered();
  await on(f, {}, async (v) => {
    await filterBy(v, 'word', '=', 'w1500');
    make('ALTER TABLE t RENAME COLUMN word TO WORD;', f); await v.host().changed(); await v.idle();
    assert.equal(await v.text('.where'), 'Matches 1–1 of 1');       // for SQLite it is the same name
    assert.deepEqual(await column(v, 'WORD'), ['w1500']);
    assert.equal(await v.page.$eval('.col', (e) => e.selectedOptions[0].textContent), 'WORD');
  });
  f = make(`CREATE TABLE "constructor"("constructor" TEXT, "__proto__" INT, "-1" TEXT, "É" TEXT, "é" TEXT); INSERT INTO "constructor" VALUES('a', 1, 'x', 'upper', 'lower'), ('b', 2, 'y', 'u2', 'l2');`);
  await on(f, {}, async (v) => {
    await filterBy(v, '-1', '=', 'y');
    assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
    await filterBy(v, 'é', '=', 'lower');
    assert.deepEqual(await column(v, 'constructor'), ['a']);
    await v.page.locator('.hc button', { hasText: '__proto__' }).click(); await v.idle();
    assert.equal(await v.page.locator('[aria-sort="ascending"]').count(), 1);
  });
  f = make("CREATE TABLE t(k TEXT PRIMARY KEY, n); INSERT INTO t VALUES('a', 1), ('b', 2);");
  await on(f, {}, async (v) => {
    await filterBy(v, 'rowid', '=', '2');
    assert.equal(await v.text('.where'), 'Matches 1–1 of 1');
    make('DROP TABLE t; CREATE TABLE t(k TEXT PRIMARY KEY, n) WITHOUT ROWID; INSERT INTO t VALUES(\'a\', 1), (\'b\', 2);', f); await v.host().changed(); await v.idle();
    assert.match(await v.text('.note'), /no longer has row ids, so the filter on it was removed/);
    assert.equal(await v.text('.where'), 'Rows 1–2 of 2');
  });
});
