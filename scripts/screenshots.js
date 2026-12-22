'use strict';
// Listing pictures and one picture per state and theme.  NODE_PATH=<playwright> node scripts/screenshots.js <demo.db> <out folder> [all]
const path = require('node:path');
const fs = require('node:fs');
const { launch, show } = require('../test/browser');

(async () => {
  const [demo, out, all] = process.argv.slice(2);
  const browser = await launch();
  const shot = async (name, options, work, file = demo) => {
    const v = await show(browser, file, { height: 720, ...options });
    await v.page.waitForSelector('.r, .empty, .refused, .plan table'); await v.idle();
    v.table = async (t) => { if (options.width < 700) { await v.page.selectOption('.pick', t); return v.idle(); } await v.page.locator('.item', { hasText: new RegExp(`^${t}[\\d,]*$`) }).click(); await v.idle(); };
    await work(v); await v.page.waitForTimeout(250);
    await v.page.screenshot({ path: path.join(out, name + '.png') });
    if (v.errors.length) console.log(name, v.errors);
    await v.close();
  };
  const value = async (v) => { await v.table('plants'); await v.page.click('.v[data-r="3"][data-c="1"]'); for (let i = 0; i < 4; i++) await v.page.keyboard.press('ArrowRight'); await v.page.keyboard.press('Enter'); await v.idle(); };
  const filter = async (v) => {
    await v.table('sensor_log');
    await v.page.selectOption('.col', { label: 'celsius' }); await v.page.selectOption('.op', '>'); await v.page.fill('.want', '30.5'); await v.page.click('text="Filter"'); await v.idle();
  };
  await shot('rows-0.1.0', { state: { table: 'plants', tab: 'rows', widths: { plants: { id: 92, name: 166, price: 66, stock: 62, light: 92, care: 125 } } } }, value);
  await shot('filter-0.1.0', { theme: 'light', state: { table: 'sensor_log', tab: 'rows', widths: { sensor_log: { ' rowid': 74, at: 172, bed: 156, moisture: 98, celsius: 92, valve: 84, message: 310 } } } }, filter);
  if (all) {
    for (const theme of ['dark', 'light', 'contrast']) {
      await shot(`value-${theme}`, { theme }, value);
      await shot(`blob-${theme}`, { theme }, async (v) => { await v.table('plants'); await v.page.click('.v[data-r="2"][data-c="5"]'); await v.page.keyboard.press('ArrowRight'); await v.page.keyboard.press('ArrowRight'); await v.page.keyboard.press('Enter'); await v.idle(); });
      await shot(`none-${theme}`, { theme }, async (v) => { await v.page.fill('.want', 'nothing like this'); await v.page.click('text="Filter"'); await v.idle(); });
      const other = path.join(out, 'other.db'); fs.writeFileSync(other, 'plain text');
      await shot(`refused-${theme}`, { theme }, async () => {}, other);
      await shot(`view-${theme}`, { theme }, async (v) => { await v.table('unpaid'); });
      await shot(`structure-${theme}`, { theme }, async (v) => { await v.table('order_items'); await v.page.click('text="Structure"'); await v.idle(); });
    }
    await shot('narrow', { width: 390, height: 844 }, value);
    await shot('narrow-filter', { width: 390, height: 844, theme: 'light' }, async (v) => { await v.table('sensor_log'); });
    await shot('narrow-filtered', { width: 390, height: 844 }, filter);
    await shot('working', {}, async (v) => { await v.page.evaluate(() => window.postMessage({ type: 'progress', id: 2, what: 'filter', fraction: .42, matches: 1280 }, '*')); });
  }
  await browser.close();
})();
