'use strict';
(() => {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');
  const ANY = -1, ROWID = -2, ROW = 25, HEAD = 42, PAGE = 500;
  const saved = vscode.getState() || {};
  const s = {
    db: null, counts: {}, table: saved.table || null, tab: saved.tab || 'rows', data: null, plan: null, query: saved.query || null, from: saved.from || 0,
    active: null, anchor: null, widths: saved.widths || {}, panel: !!saved.panel, value: null, work: null, note: null, say: '', internal: !!saved.internal, find: '', restore: saved.at || null,
  };
  let nextId = 0, rowsId = 0, valueId = 0, planId = 0;
  const send = (type, m = {}) => { const id = ++nextId; vscode.postMessage({ type, id, ...m }); return id; };
  const fmt = (n) => n.toLocaleString('en-US');
  const bytes = (n) => {
    if (n < 1000) return `${n} bytes`;
    let u = -1;
    do { n /= 1000; u++; } while (n >= 999.5 && u < 3);
    return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${['KB', 'MB', 'GB', 'TB'][u]}`;
  };
  function el(tag, props = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    e.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
    return e;
  }

  // --- Frame ----------------------------------------------------------------------------------------
  let ui = null;
  function build() {
    const pager = (label, title, f) => el('button', { title, 'aria-label': title, onclick: f }, label);
    ui = {
      find: el('input', { class: 'find', type: 'search', placeholder: 'Find a table', 'aria-label': 'Find a table', oninput: (e) => { s.find = e.target.value; lists(); } }),
      lists: el('nav', { class: 'lists', 'aria-label': 'Tables' }), facts: el('div', { class: 'facts' }),
      title: el('h1'), size: el('span', { class: 'size' }), pick: el('select', { class: 'pick', 'aria-label': 'Table', onchange: (e) => choose(e.target.value) }),
      tabRows: el('button', { role: 'tab', onclick: () => tab('rows') }, 'Rows'), tabPlan: el('button', { role: 'tab', onclick: () => tab('plan') }, 'Structure'),
      col: el('select', { class: 'col', 'aria-label': 'Column to filter' }),
      op: el('select', { class: 'op', 'aria-label': 'Comparison', onchange: opChanged },
        [['contains', 'contains'], ['=', 'is'], ['!=', 'is not'], ['>', '>'], ['>=', '≥'], ['<', '<'], ['<=', '≤'], ['lacks', 'does not contain'], ['null', 'is NULL'], ['notnull', 'is not NULL']].map(([v, t]) => el('option', { value: v }, t))),
      want: el('input', { class: 'want', type: 'text', placeholder: 'Value', 'aria-label': 'Value to filter by' }),
      clear: el('button', { class: 'quiet', type: 'button', onclick: () => { s.query = s.query?.sort ? { sort: s.query.sort } : null; s.from = 0; fillFilter(); load({ first: true }); } }, 'Clear'),
      goKind: el('select', { 'aria-label': 'Go to', onchange: goChanged }, el('option', { value: 'number' }, 'Row'), el('option', { value: 'rowid' }, 'Row id')),
      go: el('input', { class: 'to', type: 'text', inputmode: 'numeric', 'aria-label': 'Go to this row' }),
      csv: el('button', { class: 'quiet', onclick: exportCsv, title: 'Save the rows of this page as a CSV file, values exactly as stored' }, 'Export CSV'),
      showValue: el('button', { class: 'quiet', onclick: () => togglePanel(), title: 'Show the whole value of the selected cell (Enter)' }, 'Value'),
      note: el('div', { class: 'note', role: 'status' }), work: el('div', { class: 'work', role: 'status' }),
      grid: el('div', { class: 'grid', tabindex: '0', role: 'grid', 'aria-label': 'Rows' }), plan: el('div', { class: 'plan' }), panel: el('aside', { class: 'panel', 'aria-label': 'Value' }),
      first: pager('First', 'First rows', () => page('first')), prev: pager('Previous', 'Previous rows (Page Up at the top)', () => page('prev')),
      where: el('span', { class: 'where' }), next: pager('Next', 'Next rows (Page Down at the bottom)', () => page('next')), last: pager('Last', 'Last rows', () => page('last')),
      say: el('span', { class: 'say', role: 'status' }), read: el('span'), strip: null,
    };
    ui.bar = el('div', { class: 'bar' },
      el('form', { onsubmit: (e) => { e.preventDefault(); applyFilter(); } }, ui.col, ui.op, ui.want, el('button', { class: 'primary', type: 'submit' }, 'Filter'), ui.clear),
      el('span', { class: 'gap' }),
      el('form', { onsubmit: (e) => { e.preventDefault(); goTo(); } }, ui.goKind, ui.go, el('button', { class: 'quiet', type: 'submit' }, 'Go')), ui.showValue, ui.csv);
    const ns = 'http://www.w3.org/2000/svg';
    ui.strip = document.createElementNS(ns, 'svg');
    ui.strip.setAttribute('class', 'strip');
    ui.strip.setAttribute('viewBox', '0 0 240 10');
    ui.strip.setAttribute('preserveAspectRatio', 'none');
    ui.strip.setAttribute('role', 'img');
    app.replaceChildren(el('div', { class: 'frame' },
      el('div', { class: 'side' }, ui.find, ui.lists, ui.facts),
      el('div', { class: 'main' }, el('div', { class: 'top' }, ui.title, ui.pick, ui.size, el('div', { class: 'tabs', role: 'tablist' }, ui.tabRows, ui.tabPlan)), ui.bar, ui.note, ui.work,
        el('div', { class: 'body' }, ui.grid, ui.plan, ui.panel)),
      el('div', { class: 'foot' }, el('div', { class: 'pager' }, ui.first, ui.prev, ui.where, ui.next, ui.last), ui.say,
        el('div', { class: 'meter', title: 'Which parts of the file were read since it was opened' }, ui.strip, ui.read))));
    ui.grid.addEventListener('scroll', () => requestAnimationFrame(paint));
    ui.grid.addEventListener('keydown', keys);
    ui.panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') togglePanel(false); });
    ui.grid.addEventListener('mousedown', press);
    new ResizeObserver(() => paint()).observe(ui.grid);
    ui.sheet = el('div', { class: 'sheet' });
    ui.grid.append(ui.sheet);
  }

  const info = () => s.db?.tables.find((t) => t.name === s.table);
  const count = (name) => (Object.hasOwn(s.counts, name) ? s.counts[name] : null);
  const ownWidths = (name) => (Object.hasOwn(s.widths, name) ? s.widths[name] : {});

  function save() {
    const d = s.data;
    vscode.setState({ table: s.table, tab: s.tab, query: s.query, from: s.from, panel: s.panel, internal: s.internal, widths: s.widths,
      at: d && !s.query && !d.query ? { number: d.numbers[0] ?? null, rowid: d.rows[0]?.id ?? null } : null });
  }

  function lists() {
    const want = s.find.toLowerCase();
    const groups = [['Tables', (t) => t.kind === 'table' && !t.internal], ['Views', (t) => t.kind === 'view'], ['Virtual tables', (t) => t.kind === 'virtual'], ['Internal tables', (t) => t.internal]];
    const out = [];
    for (const [title, test] of groups) {
      const all = s.db.tables.filter(test), list = all.filter((t) => t.name.toLowerCase().includes(want)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      if (!all.length || (want && !list.length)) continue;
      const own = title.startsWith('Internal');
      const open = !own || s.internal || want || list.some((t) => t.name === s.table);
      out.push(el('h2', {}, own ? el('button', { 'aria-expanded': String(!!open), onclick: () => { s.internal = !open; save(); lists(); } }, `${open ? '▾' : '▸'} ${title}`) : `${title} (${fmt(all.length)})`));
      if (open) for (const t of list) out.push(el('button', { class: 'item', 'aria-current': String(t.name === s.table), title: t.name, onclick: () => choose(t.name) }, el('span', { class: 'n' }, t.name || '(no name)'), el('span', { class: 'c' }, count(t.name) === null ? '' : fmt(count(t.name)))));
    }
    if (!out.length) out.push(el('p', { class: 'empty' }, want ? 'No table by that name.' : 'This database has no tables.'));
    ui.lists.replaceChildren(...out);
    ui.find.hidden = s.db.tables.length < 10;
    ui.pick.replaceChildren(...s.db.tables.map((t) => el('option', { value: t.name, selected: t.name === s.table }, t.name)));
    const i = s.db.info;
    ui.facts.replaceChildren(...[el('div', {}, `${bytes(i.size)}, ${i.encoding}`), el('div', {}, `${fmt(i.pages)} ${i.pages === 1 ? 'page' : 'pages'} of ${fmt(i.pageSize)} bytes`),
      i.wal && el('div', { title: 'Committed changes that SQLite has not yet moved into the main file. They are included here.' }, `Includes ${bytes(i.wal.size)} from the -wal file`),
      i.journal && el('div', { title: 'A program stopped in the middle of a change. The rows shown are those from before it.' }, 'Unfinished change left out')].filter(Boolean));
  }

  function choose(name) {
    if (name === s.table && (s.data || s.ask)) return;
    s.table = name; s.query = null; s.from = 0; s.data = null; s.plan = null; s.ask = s.planAsk = null; s.work = null; s.active = s.anchor = null; s.value = null; s.note = s.lost = null; s.say = '';
    const t = info();
    s.tab = t && t.kind !== 'table' ? 'plan' : s.tab;
    show();
  }

  function show() {
    lists(); fillFilter(); body(); plan(); panel();
    if (s.tab === 'plan') loadPlan(); else load(s.restore?.number > 0 && count(s.table) !== null ? { number: s.restore.number } : s.restore?.rowid && s.restore.number !== 0 ? { rowid: s.restore.rowid } : { first: true });
    s.restore = null;
    calm(); frame();
  }

  function tab(name) {
    s.tab = name;
    if (name === 'plan' && !s.plan && !s.planAsk) loadPlan();
    if (name === 'rows' && !s.data && !s.ask) load({ first: true });
    frame(); save();
    if (name === 'plan') plan(); else if (!s.data) body();
    if (name === 'rows') paint();
  }

  function frame() {
    const t = info(), rows = s.tab === 'rows';
    ui.title.textContent = s.table ?? '';
    ui.title.title = s.table ?? '';
    const n = count(s.table);
    ui.size.replaceChildren(!t ? '' : t.kind === 'view' ? 'View' : t.kind === 'virtual' ? 'Virtual table' : n !== null ? `${fmt(n)} ${n === 1 ? 'row' : 'rows'}` : el('button', { class: 'link', title: 'Reads the start of every page of this table', onclick: () => { s.work = { id: send('count', { table: s.table }), text: 'Counting rows' }; working(); } }, 'Count rows'));
    ui.tabRows.setAttribute('aria-selected', String(rows)); ui.tabPlan.setAttribute('aria-selected', String(!rows));
    ui.bar.hidden = !rows || t?.kind !== 'table';
    ui.grid.hidden = !rows; ui.plan.hidden = rows; ui.panel.hidden = !rows || !s.panel;
    ui.showValue.setAttribute('aria-pressed', String(s.panel));
    notes(); working(); foot();
  }

  // --- Filter and go to -----------------------------------------------------------------------------
  // Menu entries carry the column's name: places in the table change with its definition.
  const entry = (c) => (typeof c === 'string' ? `name:${c}` : String(c));
  const entryColumn = (v) => (v.startsWith('name:') ? v.slice(5) : Number(v));
  // The table has other columns than the menu. What is chosen and typed there stays, if its column does.
  function newColumns() {
    const { value } = ui.col, op = ui.op.value, want = ui.want.value;
    fillFilter();
    if (s.query?.filter) return;
    ui.op.value = op; ui.want.value = want;
    if ([...ui.col.options].some((o) => o.value === value && !o.disabled)) ui.col.value = value;
    opChanged();
  }
  function fillFilter() {
    const cols = s.data?.columns || [];
    const f = s.query?.filter;
    ui.col.replaceChildren(el('option', { value: ANY }, 'Any column'), s.data?.rowidName && el('option', { value: ROWID }, s.data.rowidName) || '', ...cols.map((c) => el('option', { value: entry(c.name), disabled: c.generated === 'virtual' }, c.name)));
    ui.col.value = entry(f ? f.column : ANY);
    if (f) { ui.op.value = f.op; ui.want.value = f.value; } else ui.want.value = '';
    ui.clear.hidden = !f;
    ui.goKind.hidden = !!s.data?.withoutRowid;
    if (s.data?.withoutRowid) ui.goKind.value = 'number';
    opChanged(); goChanged();
  }
  function opChanged() { ui.want.hidden = ui.op.value === 'null' || ui.op.value === 'notnull'; }
  function goChanged() { ui.go.placeholder = ui.goKind.value === 'number' ? 'Number' : 'Id'; }
  function applyFilter() {
    const op = ui.op.value;
    if (!ui.want.hidden && ui.want.value === '' && op !== '=' && op !== '!=') { ui.want.focus(); return; }
    s.query = { ...(s.query?.sort ? { sort: s.query.sort } : {}), filter: { column: entryColumn(ui.col.value), op, value: ui.want.hidden ? '' : ui.want.value } };
    s.from = 0;
    ui.clear.hidden = false;
    load({ first: true });
  }
  function goTo() {
    const text = ui.go.value.replace(/[\s,_]/g, '');
    if (!/^-?\d+$/.test(text) || (ui.goKind.value === 'number' && !(Number(text) >= 1))) { tell(ui.goKind.value === 'number' ? 'Type a row number, starting at 1.' : 'Type a whole number.'); return; }
    if (s.query) { s.query = null; s.from = 0; fillFilter(); }
    s.seek = ui.goKind.value === 'number' ? { number: Number(text) - 1 } : { rowid: text };
    load(s.seek);
  }

  // --- Loading --------------------------------------------------------------------------------------
  // The requested view is s.table, s.tab, s.query and s.from. Until it is answered, s.ask (rows) or s.planAsk
  // (structure) holds the open request. The shown rows are s.data, which carries its own table, query and place:
  // every label on the rows comes from there, never from the request.
  function load(at, keep) {
    s.ask = null; s.note = null;
    if (!keep) s.lost = null;
    if (info()?.kind !== 'table') { s.data = null; calm(); body(); return; }
    const d = s.data, ids = d?.rows.length ? [d.rows[0].id, d.rows.at(-1).id] : [null, null];
    s.ask = { at, keep: !!keep, land: s.land, seek: s.seek, col: s.active?.c ?? 0, generation: d?.generation,
      near: d && { first: ids[0], last: ids[1], number: d.numbers[0] ?? null, count: d.rows.length } };
    s.land = s.seek = null;
    askRows();
  }
  function askRows() {
    const a = s.ask;
    a.flying = true;
    a.id = rowsId = send('rows', { table: s.table, generation: a.generation, ...(s.query ? { query: s.query, from: s.from } : { at: a.at, near: a.near }) });
    clearTimeout(s.slow);
    s.slow = setTimeout(() => { if (s.ask === a && a.flying && !s.late) { s.work ??= { id: a.id, text: s.query?.sort ? 'Sorting' : s.query ? 'Filtering' : 'Reading' }; working(); } }, 150);
    foot();
  }
  function loadPlan() { s.planAsk = {}; askPlan(); }
  function askPlan() { s.planAsk.flying = true; s.planAsk.id = planId = send('structure', { table: s.table }); }

  // The file cannot be read just now. What is shown stays, and whatever is still open is asked again until it is
  // answered. The next try is planned before anything is drawn or sent, so no error can end the chain.
  function later(m) {
    s.late = { code: m.code, message: m.message, open: m.request === 'open' || m.request === 'value' || !!s.late?.open };
    s.retry ??= setTimeout(retry, 1500);
  }
  function retry() {
    s.retry = null;
    if (!s.late) return;
    s.retry = setTimeout(retry, 1500);
    if (s.opening || s.ask?.flying || s.planAsk?.flying) return;
    s.opening = true;
    send('open');                        // its answer asks again for what is open: gotDb
  }
  function calm() {
    if (!s.late || s.late.open || s.ask || s.planAsk) return;
    s.late = null; clearTimeout(s.retry); s.retry = null;
    if (s.value?.kind === 'error') askValue();
  }

  function page(to) {
    if (!s.data || s.ask) return;
    const d = s.data;
    if ((to === 'next' || to === 'last') && !d.after) return;
    if ((to === 'prev' || to === 'first') && !d.before) return;
    s.land = to === 'prev' ? 'end' : 'start';
    if (s.query) {
      if (to === 'last') return;
      s.from = to === 'next' ? s.from + PAGE : to === 'prev' ? Math.max(0, s.from - PAGE) : 0;
      return load({});
    }
    load({ first: { first: true }, prev: { before: true }, next: { after: true }, last: { last: true } }[to]);
  }

  // The file changed: read the same place again.
  function reload() {
    const d = s.data;
    if (!d || s.query) { s.from = 0; return load({ first: true }, true); }
    const n = d.numbers[0], id = d.rows[0]?.id;
    load(n === 0 || (n === null && !id) ? { first: true } : id ? { rowid: id } : { first: true }, true);
  }

  // The shown rows come from an older state of the file.
  function outdated() {
    // Filters and sorts can mean reading the whole table: leave that to the reader of the page, unless the
    // columns themselves changed.
    if (s.data.query && info()?.schema === s.data.schema) { s.note = { text: 'The database changed since this result was made.', act: ['Run again', reload] }; notes(); } else reload();
  }

  window.addEventListener('message', ({ data: m }) => {
    // First of all: this request is no longer under way. If showing its answer fails, a retry may ask again.
    if (m.type === 'db' || m.request === 'open') s.opening = false;
    if (m.id === rowsId && s.ask && (m.type === 'error' || (m.type === 'rows' && !m.partial))) s.ask.flying = false;
    if (m.id === planId && s.planAsk && (m.type === 'error' || m.type === 'structure')) s.planAsk.flying = false;
    if (m.meter) meter(m.meter);
    if (m.type === 'db') return gotDb(m);
    if (m.type === 'reopen') return send('open');
    if (m.type === 'error') return failed(m);
    if (!ui) return;
    if (m.type === 'counts') { if (m.generation === s.db.generation) { Object.assign(s.counts, m.counts); lists(); if (count(s.table) !== null) { if (s.data?.generation === m.generation && !s.data.query) s.data.total ??= count(s.table); } frame(); } }
    if (m.type === 'count') { s.counts[m.table] = m.total; if (s.work?.id === m.id) s.work = null; if (s.data?.table === m.table && !s.data.query) s.data.total = m.total; lists(); frame(); }
    if (m.type === 'progress') { if (m.id === rowsId || m.id === s.work?.id) { s.work = { id: m.id, text: { sort: 'Sorting', filter: 'Filtering', count: 'Counting rows' }[m.what], ...m }; working(); } }
    if (m.type === 'rows' && m.id === s.ask?.id) gotRows(m);
    if (m.type === 'structure' && m.id === s.planAsk?.id) { s.plan = m; plan(); s.planAsk = null; calm(); notes(); }
    if (m.type === 'value' && m.id === valueId) { s.value = m; panel(); }
    if (m.type === 'copied') tell(m.rows * m.columns === 1 ? 'Copied the value' : `Copied ${fmt(m.rows)} × ${fmt(m.columns)} cells${m.format === 'json' ? ' as JSON' : m.header ? ' with column names' : ''}`);
    if (m.type === 'saved' && m.where) tell(`Saved ${m.rows ? `${fmt(m.rows)} rows to ` : ''}${m.where}${m.left ? `, without ${m.left} computed column${m.left > 1 ? 's' : ''}` : ''}`);
  });

  function gotDb(m) {
    const first = !ui;
    if (!ui) build();
    s.db = m;
    if (s.late) s.late.open = false;
    s.counts = Object.fromEntries(m.tables.filter((t) => t.count !== null).map((t) => [t.name, t.count]));
    if (!info()) {
      s.table = (m.tables.find((t) => t.kind === 'table' && !t.internal) || m.tables.find((t) => t.kind !== 'table') || m.tables[0])?.name ?? null;
      s.query = null; s.data = null; s.plan = null; s.restore = null; s.value = null; s.ask = s.planAsk = null; s.active = s.anchor = null;
      if (info() && info().kind !== 'table') s.tab = 'plan';
      if (s.table === null) { calm(); lists(); frame(); return body(); }
      return show();
    }
    if (first) return show();
    if (s.ask && !s.ask.flying) askRows();
    if (s.planAsk && !s.planAsk.flying) askPlan();
    if (!s.ask && s.data && s.data.generation !== m.generation) outdated();
    if (!s.planAsk && s.plan && s.plan.generation !== m.generation) { if (s.tab === 'plan') loadPlan(); else s.plan = null; }
    calm(); lists(); frame();
  }

  function gotRows(m) {
    const ask = s.ask;
    if (!m.partial) { s.work = null; clearTimeout(s.slow); }
    if (!m.partial && m.query && m.from > 0 && !m.rows.length) {
      // The result became shorter since the page before this one was read.
      s.from = m.total ? Math.floor((m.total - 1) / PAGE) * PAGE : 0;
      if (s.from < m.from) { ask.generation = m.generation; return askRows(); }
    }
    const first = !s.data || s.data.table !== m.table, begun = s.data?.id === m.id;
    // The selected cell is found again by its column's name and, for the same rows, its row id.
    const was = !first && s.cols?.[ask.keep && s.active ? s.active.c : ask.col]?.key, wasId = ask.keep && !first ? s.data.rows[s.active?.r]?.id : null;
    const changed = !first && s.data.schema !== m.schema;
    s.data = m;
    widths();
    const col = Math.max(0, s.cols.some((c) => c.key === was) ? s.cols.findIndex((c) => c.key === was) : Math.min(ask.col, s.cols.length - 1));
    if (m.dropped.length) {
      s.query = m.query || null; s.from = 0;
      s.lost = m.dropped.map((x) => `${x.column === null ? 'This table no longer has row ids' : x.why === 'gone' ? `The column “${x.column}” is no longer in this table` : `The column “${x.column}” is now computed and not stored`}, so ${x.what === 'filter' ? 'the filter on it was removed' : 'the rows are no longer sorted by it'}.`).join(' ');
    } else if (m.query) s.query = m.query;          // names as the table spells them now
    if (m.total !== null && !m.query) s.counts[m.table] = m.total;
    if (first || m.dropped.some((x) => x.what === 'filter')) fillFilter(); else if (changed) newColumns();
    if (m.partial) {
      if (!begun) { s.active = s.anchor = null; clearTimeout(s.asking); s.value = null; panel(); }
    } else {
      const end = ask.land === 'end' ? m.rows.length - 1 : 0;
      if (ask.keep && s.active && !m.dropped.length) { s.active = m.rows.length ? { r: wasId && m.rows.some((r) => r.id === wasId) ? m.rows.findIndex((r) => r.id === wasId) : Math.min(s.active.r, m.rows.length - 1), c: col } : null; } else {
        s.active = m.rows.length ? { r: end, c: col } : null;
        ui.grid.scrollTop = ask.land === 'end' ? 1e7 : 0;
      }
      s.anchor = s.active;
      if (ask.seek) {
        if (m.found === false) tell(`There is no row with id ${ask.seek.rowid}. Showing the next one.`);
        else if (ask.seek.number !== undefined && m.numbers.length && m.numbers[0] !== null && ask.seek.number > m.numbers.at(-1)) { tell(`There are only ${fmt(m.total)} rows. Showing the last.`); s.active = s.anchor = { r: m.rows.length - 1, c: col }; }
      }
      if (changed) { s.value = null; panel(); }
      askValue();
    }
    body();
    if (!m.partial) { if (s.active) reveal(); s.ask = null; calm(); }
    frame(); save();
  }

  function failed(m) {
    const other = /NOTADB|ENCRYPTED|OLD/.test(m.code), gone = /BUSY|ENOENT/.test(m.code);
    const rows = !!s.ask && m.id === s.ask.id, structure = !!s.planAsk && m.id === s.planAsk.id;
    if (rows) { s.work = null; clearTimeout(s.slow); }
    // Often only a moment: a program in the middle of writing, or replacing the file.
    if (s.db ? (m.request === 'open' && (gone || m.code === 'CORRUPT')) || (gone && (rows || structure || (m.request === 'value' && m.id === valueId))) : m.code === 'BUSY') {
      later(m);
      if (s.db) {
        if (m.request === 'value') { s.value = { kind: 'error', text: m.message }; panel(); }
        frame();
        if (!s.data) body();
        if (!s.plan) plan();
        return;
      }
    }
    if (!s.db || m.request === 'open') {
      if (s.db || m.code !== 'BUSY') { s.late = null; clearTimeout(s.retry); s.retry = null; }
      ui = null; s.db = null; s.data = null; s.plan = null; s.ask = s.planAsk = null; s.work = null; s.value = null; s.active = s.anchor = null;
      app.replaceChildren(el('div', { class: 'refused', role: 'alert' }, el('h1', {}, other ? 'Not a readable SQLite database' : 'The database could not be opened'), el('p', {}, m.message),
        el('div', { class: 'acts' }, el('button', { class: 'primary', onclick: () => send('open') }, 'Try again'), other && el('button', { class: 'quiet', onclick: () => send('reopenWith') }, 'Open with another editor'))));
      return;
    }
    if (rows) {
      // Its place in the file is lost: the same request again finds it from the shown rows.
      if (m.code === 'STALE' && s.ask.generation !== null) { s.ask.generation = null; return askRows(); }
      const ask = s.ask, d = ask.keep ? null : s.data, asked = s.query;
      s.ask = null;
      if (m.code === 'STOPPED') tell('Stopped.'); else s.note = { text: d ? `${m.message} The rows shown are those from before.` : m.message, bad: true };
      if (d) { s.query = d.query || null; s.from = d.from || 0; ui.clear.hidden = !s.query?.filter; } else if (m.code !== 'STOPPED') s.data = null;
      else if (!s.data && asked) { s.query = null; s.from = 0; fillFilter(); return load({ first: true }); }
      calm(); frame(); body();
      return;
    }
    if (structure) { s.planAsk = null; calm(); return tell(m.message); }
    if (/^(rows|structure)$/.test(m.request) || (m.request === 'value' && m.id !== valueId)) return;      // nobody waits for it any more
    if (m.id === s.work?.id) { s.work = null; working(); }
    if (m.id === valueId && m.request === 'value') { s.value = { kind: 'error', text: m.message }; panel(); } else tell(m.code === 'STALE' ? 'The database changed, so nothing was copied or saved. Try again with the new rows.' : m.message);
    if (m.code === 'STALE' && !s.ask && s.data) outdated();
  }

  // Why the shown content is not the newest, or not what was asked for.
  function lateText() {
    const why = s.late.code === 'BUSY' ? 'Another program is writing to this database' : s.late.code === 'ENOENT' ? 'The file is not there at the moment' : `The file cannot be read at the moment (${s.late.message.replace(/\.$/, '')})`;
    if (s.tab === 'plan') return s.plan ? `${why}. This structure is from a moment ago; trying again.` : `${why}; trying again.`;
    const d = s.data, same = (k) => JSON.stringify(s.query?.[k]) === JSON.stringify(d.query?.[k]);
    if (!d) return `${why}; trying again.`;
    if (!s.ask || s.ask.keep) return `${why}. These rows are from a moment ago; trying again.`;
    if (d.partial && same('filter')) return `${why}. These are the matches found before that; the search starts again.`;
    const before = !same('filter') ? (s.query?.filter ? 'your filter' : 'you cleared the filter') : !same('sort') ? 'your sorting' : 'you moved on';
    return `Showing the rows from before ${before}. ${why}; trying again.`;
  }

  // --- Messages, progress and the foot --------------------------------------------------------------
  function notes() {
    const d = s.data, list = [];
    if (s.late) list.push({ text: lateText() });
    if (s.tab === 'rows') {
      if (s.lost) list.push({ text: s.lost });
      if (s.note) list.push(s.note);
      if (d?.problem) list.push({ text: d.problem, bad: true });
      if (d?.error) list.push({ text: `${d.error} The rows before that point are shown.`, bad: true });
      for (const n of d?.notes || []) {
        if (n === 'virtual') list.push({ text: 'Computed columns are not stored in the file, so they were not searched.' });
        if (n === 'default') list.push({ text: 'Some rows have a default value this viewer cannot work out. They were left out of the comparison.' });
        if (n === 'long') list.push({ text: 'Some values are longer than 64 KB. They were ordered by their first 64 KB.' });
        if (n.startsWith('collation:')) list.push({ text: `This column has its own sort order (${n.slice(10)}), known only to the program that made it. The rows are sorted by their bytes instead.` });
      }
    }
    ui.note.hidden = !list.length;
    ui.note.className = 'note' + (list.some((n) => n.bad) ? ' bad' : '');
    ui.note.replaceChildren(...list.flatMap((n) => [el('span', {}, n.text), n.act && el('button', { class: 'quiet', onclick: n.act[1] }, n.act[0])]).filter(Boolean));
  }

  function working() {
    const w = s.work;
    ui.work.hidden = !w;
    if (!w) { ui.work.replaceChildren(); return; }
    if (!ui.work.firstChild) {
      ui.done = el('div', { class: 'done' }); ui.doing = el('span');
      ui.work.append(el('div', { class: 'track' }, ui.done), ui.doing, el('button', { class: 'quiet', onclick: () => send('cancel', { target: s.work?.id }) }, 'Stop'));
    }
    ui.done.style.width = `${Math.round((w.fraction || 0) * 100)}%`;
    ui.doing.textContent = `${w.text}${w.fraction ? `, about ${Math.round(w.fraction * 100)}% of the table read` : ''}${w.matches ? `, ${fmt(w.matches)} found so far` : ''}`;
  }

  function foot() {
    const d = s.data, rows = s.tab === 'rows' && d;
    for (const b of [ui.first, ui.prev]) b.disabled = !rows || !d.before || !!s.ask;
    ui.next.disabled = !rows || !d.after || !!s.ask;
    ui.last.disabled = !rows || !d.after || !!s.ask || !!d.query;
    ui.last.title = d?.query ? (d.query.sort ? 'Click the column again to see the other end' : 'Known only after the whole table is read') : 'Last rows';
    let text = '';
    if (rows && d.rows.length) {
      const a = d.query ? d.from : d.numbers[0], n = d.rows.length;
      const total = d.total ?? (d.query || d.generation !== s.db.generation ? null : count(d.table));
      const what = d.query?.filter ? 'Matches' : 'Rows';
      if (a !== null) text = `${what} ${fmt(a + 1)}–${fmt(a + n)}${total !== null ? ` of ${fmt(total)}` : ''}`;
      else text = !d.after ? `Last ${fmt(n)} rows` : `${fmt(n)} rows from id ${d.rows[0].id ?? ''}`;
    } else if (rows) text = d.query?.filter ? 'No matches' : 'No rows';
    ui.where.textContent = text;
    let say = s.say;
    if (!say && rows && d.query && !d.partial) {
      say = d.via ? `Used ${d.via === 'row id' ? 'the row id' : `index ${d.via}`}, no full read` : `${d.stopped ? 'Stopped after' : 'Compared'} ${fmt(d.scanned)} rows`;
      if (!d.via && d.passes > 1) say += ` in ${d.passes} passes`;
    }
    ui.say.textContent = say || '';
    ui.csv.disabled = !rows || !d.rows.length;
  }
  function tell(text) { s.say = text; foot(); clearTimeout(s.saying); s.saying = setTimeout(() => { s.say = ''; if (ui) foot(); }, 6000); }

  function meter({ read, size, touched }) {
    if (!ui) return;
    ui.read.textContent = read <= size ? `Read ${bytes(read)} of ${bytes(size)}` : `Read ${bytes(read)}, file ${bytes(size)}`;
    const out = [];
    for (let i = 0; i < touched.length; i++) {
      if (touched[i] !== '1') continue;
      let j = i;
      while (touched[j + 1] === '1') j++;
      const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      r.setAttribute('x', i); r.setAttribute('width', j - i + 1); r.setAttribute('height', 10);
      out.push(r);
      i = j;
    }
    ui.strip.replaceChildren(...out);
    ui.strip.setAttribute('aria-label', `${Math.round([...touched].filter((c) => c === '1').length / touched.length * 100)}% of the file's sections touched`);
  }

  // --- Grid -----------------------------------------------------------------------------------------
  // Column widths follow the shown values until the reader of the page changes them.
  function widths() {
    const d = s.data;
    const own = ownWidths(s.table);
    const ctx = (widths.ctx ??= document.createElement('canvas').getContext('2d'));
    const style = getComputedStyle(document.body);
    const measure = (t, bold) => { ctx.font = `${bold ? '600 ' : ''}${style.fontSize} ${style.fontFamily}`; return ctx.measureText(t).width; };
    s.cols = [];
    const last = d.numbers.at(-1);
    s.gutter = Math.ceil(Math.max(44, measure(last === null || last === undefined ? '' : fmt(last + 1)) + 20));
    let x = s.gutter;
    const add = (key, name, type, get, c) => {
      let w = Math.max(measure(name, true) + 34, measure(type || '') * .88 + 22, 56);
      for (let i = 0; i < d.rows.length; i += d.rows.length > 120 ? 5 : 1) w = Math.max(w, measure(cellText(get(d.rows[i])).slice(0, 60)) + 20);
      w = (Object.hasOwn(own, key) && own[key]) || Math.ceil(Math.min(w, 340));
      s.cols.push({ c, key, name, type, x, w });
      x += w;
    };
    if (d.rowidName) add(' rowid', d.rowidName, 'row id', (r) => ['i', r.id], ROWID);
    d.columns.forEach((c, i) => add(c.name, c.name, [c.pk && 'key', c.type].filter(Boolean).join(', '), (r) => r.cells[i], i));
    s.width = x;
  }

  const KINDS = { i: 'i', r: 'r_', t: 't', b: 'b', m: 'm' };
  function cellText(v) {
    if (!v) return 'NULL';
    if (v[0] === 'm') return v[1] === 'virtual' ? 'computed, not stored' : 'default not known';
    if (v[0] === 'b') return `${fmt(v[2])} bytes  ${v[1]}${v[2] * 2 > v[1].length ? '…' : ''}`;
    return v[1];
  }
  const CONTROL = /[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
  const sign = (c) => (c === '\n' ? '↵' : c === '\t' ? '→' : c === '\r' ? '␍' : c < ' ' ? String.fromCharCode(0x2400 + c.charCodeAt(0)) : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

  function valueOf(row, col) { return col.c === ROWID ? ['i', row.id] : row.cells[col.c]; }

  function body() {
    const d = s.data;
    const t = info();
    if (!d || !d.rows.length) {
      ui.sheet.style.width = ui.sheet.style.height = '';
      if (d && d.columns.length) { widths(); layout(); }
      let title = '', text = '';
      if (!s.table) { title = 'This database is empty'; text = 'It has no tables yet.'; }
      else if (t?.kind === 'view') { title = 'Views are not run here'; text = 'A view is a saved query. This viewer reads tables straight from the file and does not run SQL, so it cannot show the rows of a view. Its definition is under Structure.'; }
      else if (t?.kind === 'virtual') { title = 'Rows made by a module'; text = `This is a virtual table${t.module ? ` (${t.module})` : ''}. Its rows come from an SQLite module, not from a table in the file. The tables that module stores its data in are in the list.`; }
      else if (!d && s.ask && s.late) { title = 'Not read yet'; text = 'The rows appear here as soon as the file can be read.'; }
      else if (d?.query?.filter) { title = 'No matching rows'; text = d.via ? 'No row has that id.' : `${d.stopped ? 'Stopped after' : 'All'} ${fmt(d.scanned)} rows were compared.`; }
      else if (d) { title = 'No rows'; text = 'This table is empty.'; }
      const msg = title && el('div', { class: 'empty' }, el('h2', {}, title), el('p', {}, text));
      ui.sheet.replaceChildren(...[d?.columns.length && header(), msg].filter(Boolean));
      return;
    }
    layout();
    ui.sheet.replaceChildren(header());
    paint(true);
  }

  function layout() {
    ui.sheet.style.width = `${s.width}px`;
    ui.sheet.style.height = `${HEAD + s.data.rows.length * ROW}px`;
    ui.grid.setAttribute('aria-rowcount', s.data.total ?? -1);
    ui.grid.setAttribute('aria-colcount', s.cols.length);
  }

  function visible() {
    const left = ui.grid.scrollLeft, right = left + ui.grid.clientWidth;
    let a = s.cols.findIndex((c) => c.x + c.w > left + s.gutter), b = a;
    if (a < 0) a = b = 0;
    while (b < s.cols.length && s.cols[b].x < right) b++;
    return [a, b];
  }

  function header() {
    const [a, b] = visible();
    const sort = s.data.query?.sort;
    ui.head = el('div', { class: 'head', role: 'row' }, el('div', { class: 'corner', role: 'columnheader' }, 'Row'));
    ui.head.firstChild.style.width = `${s.gutter}px`;
    for (const col of s.cols.slice(a, b)) {
      const def = s.data.columns[col.c], on = !!sort && sort.column === named(col), fixed = def?.generated === 'virtual';
      const cell = el('div', { class: 'hc', role: 'columnheader', 'aria-sort': on ? (sort.desc ? 'descending' : 'ascending') : 'none' },
        el('button', { tabindex: '-1', disabled: fixed, title: `${col.name}${col.type ? `, ${col.type}` : ''}${fixed ? ', computed when a query runs' : '\nClick to sort'}`, onclick: () => sortBy(named(col)) },
          el('span', { class: 'nm' }, el('span', {}, col.name), on && el('span', {}, sort.desc ? '↓' : '↑')), el('span', { class: 'ty' }, col.type || '\u00a0')),
        el('div', { class: 'grip', onmousedown: (e) => resize(e, col), ondblclick: () => { delete ownWidths(s.table)[col.key]; widths(); body(); save(); } }));
      cell.style.left = `${col.x}px`; cell.style.width = `${col.w}px`;
      ui.head.append(cell);
    }
    ui.shown = [a, b];
    return ui.head;
  }

  // How filters and sorts refer to a column: by name, or ROWID.
  const named = (col) => (col.c === ROWID ? ROWID : col.name);
  function sortBy(c) {
    const now = s.query?.sort;
    const sort = !now || now.column !== c ? { column: c, desc: false } : !now.desc ? { column: c, desc: true } : null;
    const filter = s.query?.filter;
    s.query = sort || filter ? { ...(filter && { filter }), ...(sort && { sort }) } : null;
    s.from = 0;
    load({ first: true });
  }

  function resize(e, col) {
    e.preventDefault(); e.stopPropagation();
    const from = e.clientX, w = col.w;
    const move = (ev) => { if (!Object.hasOwn(s.widths, s.table)) s.widths[s.table] = {}; s.widths[s.table][col.key] = Math.max(40, Math.round(w + ev.clientX - from)); widths(); body(); };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); save(); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  }

  const range = () => {
    if (!s.active) return null;
    const a = s.active, b = s.anchor || a;
    return { r0: Math.min(a.r, b.r), r1: Math.max(a.r, b.r), c0: Math.min(a.c, b.c), c1: Math.max(a.c, b.c) };
  };

  function paint() {
    if (!ui || !s.data?.rows.length || s.tab !== 'rows') return;
    const d = s.data, top = ui.grid.scrollTop, [a, b] = visible();
    if (ui.shown[0] !== a || ui.shown[1] !== b) { const old = ui.head; old.replaceWith(header()); }
    const r0 = Math.max(0, Math.floor(top / ROW) - 6), r1 = Math.min(d.rows.length, Math.ceil((top + ui.grid.clientHeight) / ROW) + 6);
    const sel = range();
    const out = [ui.head];
    for (let r = r0; r < r1; r++) {
      const row = d.rows[r], n = d.numbers[r];
      const line = el('div', { class: 'r', role: 'row' }, el('div', { class: 'g', role: 'rowheader' }, n === null ? '' : fmt(n + 1)));
      line.style.top = `${HEAD + r * ROW}px`;
      line.firstChild.style.width = `${s.gutter}px`;
      for (let k = a; k < b; k++) {
        const col = s.cols[k], v = valueOf(row, col);
        const cell = el('div', { class: `v ${v ? KINDS[v[0]] : 'z'}${sel && r >= sel.r0 && r <= sel.r1 && k >= sel.c0 && k <= sel.c1 && (sel.r0 !== sel.r1 || sel.c0 !== sel.c1) ? ' sel' : ''}${s.active?.r === r && s.active.c === k ? ' on' : ''}`, role: 'gridcell', id: `c${r}-${k}` });
        cell.dataset.r = r; cell.dataset.c = k;
        cell.style.left = `${col.x}px`; cell.style.width = `${col.w}px`;
        if (v && v[0] === 't') {
          const text = v[1];
          let at = 0;
          for (const m of text.matchAll(CONTROL)) { cell.append(text.slice(at, m.index), el('span', { class: 'ctl' }, sign(m[0]))); at = m.index + m[0].length; }
          cell.append(text.slice(at));
          if (v[2]) cell.append(el('span', { class: 'more' }, `… ${bytes(v[2])}`));
          if (v[3]) { cell.append(el('span', { class: 'more' }, ' (not valid text)')); }
        } else cell.textContent = cellText(v);
        line.append(cell);
      }
      out.push(line);
    }
    ui.sheet.replaceChildren(...out);
    if (s.active) ui.grid.setAttribute('aria-activedescendant', `c${s.active.r}-${s.active.c}`); else ui.grid.removeAttribute('aria-activedescendant');
  }

  function reveal() {
    const g = ui.grid, { r, c } = s.active, col = s.cols[c];
    if (!col) return;
    const y = r * ROW;
    if (y < g.scrollTop) g.scrollTop = y;
    else if (y + HEAD + ROW > g.scrollTop + g.clientHeight) g.scrollTop = y + HEAD + ROW - g.clientHeight;
    if (col.x - s.gutter < g.scrollLeft) g.scrollLeft = col.x - s.gutter;
    else if (col.x + col.w > g.scrollLeft + g.clientWidth) g.scrollLeft = Math.min(col.x - s.gutter, col.x + col.w - g.clientWidth);
    paint();
  }

  function move(r, c, extend) {
    const d = s.data;
    s.active = { r: Math.max(0, Math.min(d.rows.length - 1, r)), c: Math.max(0, Math.min(s.cols.length - 1, c)) };
    if (!extend) s.anchor = s.active;
    reveal(); askValue();
  }

  const cellAt = (e) => { const t = e.target.closest?.('.v'); return t && { r: Number(t.dataset.r), c: Number(t.dataset.c) }; };
  function press(e) {
    if (e.button !== 0) return;
    const at = cellAt(e);
    if (!at) {
      const g = e.target.closest?.('.g');
      if (g) { const r = Number(g.nextSibling?.dataset.r); s.anchor = { r: e.shiftKey && s.anchor ? s.anchor.r : r, c: 0 }; s.active = { r, c: s.cols.length - 1 }; paint(); }
      return;
    }
    ui.grid.focus();
    move(at.r, at.c, e.shiftKey);
    // Cells are redrawn on every press, so a double click never reaches one element twice.
    if (e.detail === 2 && !s.panel) { e.preventDefault(); return togglePanel(true); }
    const drag = (ev) => { const to = cellAt(ev); if (to && (to.r !== s.active.r || to.c !== s.active.c)) move(to.r, to.c, true); };
    const up = () => { removeEventListener('mousemove', drag); removeEventListener('mouseup', up); };
    addEventListener('mousemove', drag); addEventListener('mouseup', up);
  }

  function keys(e) {
    const d = s.data;
    if (!d?.rows.length || !s.active) return;
    const mod = e.ctrlKey || e.metaKey, { r, c } = s.active, step = Math.max(1, Math.floor((ui.grid.clientHeight - HEAD) / ROW) - 1), last = d.rows.length - 1;
    const go = (y, x) => { e.preventDefault(); move(y, x, e.shiftKey); };
    switch (e.key) {
      case 'ArrowDown': if (mod) return go(last, c); if (r === last && !e.shiftKey && d.after) { e.preventDefault(); return page('next'); } return go(r + 1, c);
      case 'ArrowUp': if (mod) return go(0, c); if (r === 0 && !e.shiftKey && d.before) { e.preventDefault(); return page('prev'); } return go(r - 1, c);
      case 'ArrowRight': return go(r, mod ? s.cols.length - 1 : c + 1);
      case 'ArrowLeft': return go(r, mod ? 0 : c - 1);
      case 'PageDown': if (r === last && !e.shiftKey && d.after) { e.preventDefault(); return page('next'); } return go(r + step, c);
      case 'PageUp': if (r === 0 && !e.shiftKey && d.before) { e.preventDefault(); return page('prev'); } return go(r - step, c);
      case 'Home': if (mod) { e.preventDefault(); return d.before ? page('first') : move(0, 0); } return go(r, 0);
      case 'End': if (mod) { e.preventDefault(); return d.after && !s.query ? page('last') : move(last, s.cols.length - 1); } return go(r, s.cols.length - 1);
      case 'Enter': case ' ': e.preventDefault(); return togglePanel(!s.panel || undefined);
      case 'Escape': if (s.panel) { e.preventDefault(); togglePanel(false); } return;
      case 'a': case 'A': if (mod) { e.preventDefault(); s.anchor = { r: 0, c: 0 }; s.active = { r: last, c: s.cols.length - 1 }; paint(); } return;
      case 'c': case 'C': if (mod) { e.preventDefault(); copy(e.shiftKey ? { header: true } : {}); } return;
      default:
    }
  }

  function chosen() {
    const g = range();
    return { table: s.table, generation: s.data.generation, places: s.data.rows.slice(g.r0, g.r1 + 1).map((r) => r.p), columns: s.cols.slice(g.c0, g.c1 + 1).map((c) => c.c) };
  }
  function copy(more) { if (s.active) send('copy', { ...chosen(), ...more }); }
  function exportCsv() {
    const d = s.data;
    if (d?.rows.length) send('csv', { table: s.table, generation: d.generation, places: d.rows.map((r) => r.p), columns: s.cols.map((c) => c.c) });
  }
  document.addEventListener('copy', (e) => {
    if (document.activeElement === ui?.grid) { e.preventDefault(); copy({}); }
  });

  // --- Value panel ----------------------------------------------------------------------------------
  function togglePanel(on = !s.panel) {
    s.panel = on; s.value = null;
    frame(); save(); askValue();
    if (s.active) reveal();
    if (!on) ui.grid.focus();
  }
  function askValue() {
    clearTimeout(s.asking);
    valueId = 0;                         // an answer still under way belongs to another cell
    if (!s.panel || !s.active || !s.data) { s.value = null; return panel(); }
    s.asking = setTimeout(() => {
      const row = s.data?.rows[s.active?.r], col = s.cols[s.active?.c];
      if (!row || !col) return;
      if (col.c === ROWID) { s.value = { kind: 'integer', text: row.id }; valueId = 0; return panel(); }
      valueId = send('value', { table: s.table, generation: s.data.generation, place: row.p, column: col.c });
    }, 40);
  }

  function hexLines(hex) {
    const out = [];
    for (let i = 0; i < hex.length; i += 32) {
      const part = hex.slice(i, i + 32), pairs = part.match(/../g);
      out.push(`${(i / 2).toString(16).padStart(6, '0')}  ${pairs.map((p, k) => p + (k === 7 ? ' ' : '')).join(' ').padEnd(49)} ${pairs.map((p) => { const n = parseInt(p, 16); return n > 31 && n < 127 ? String.fromCharCode(n) : '.'; }).join('')}`);
    }
    return out.join('\n');
  }

  function panel() {
    ui.panel.hidden = !s.panel || s.tab !== 'rows';
    if (ui.panel.hidden) return;
    const v = s.value, col = s.cols?.[s.active?.c];
    const close = el('button', { 'aria-label': 'Close', title: 'Close (Escape)', onclick: () => togglePanel(false) }, '✕');
    if (!v || !col) { ui.panel.replaceChildren(el('header', {}, el('h2', {}, col ? col.name : 'Value'), el('span', { class: 'kind' }, col ? '' : 'Select a cell'), close)); return; }
    const kinds = { null: 'NULL', integer: 'INTEGER', real: 'REAL', text: `TEXT, ${bytes(v.size || 0)}`, blob: `BLOB, ${bytes(v.size || 0)}`, missing: 'Not stored', error: 'Not read' };
    const at = { table: s.table, generation: s.data.generation, place: s.data.rows[s.active.r].p, column: col.c, label: col.name };
    const json = v.json && !s.rawJson;
    const acts = [];
    if (/integer|real|text|blob/.test(v.kind)) acts.push(el('button', { class: 'quiet', onclick: () => send('copy', { table: s.table, generation: s.data.generation, places: [at.place], columns: [col.c] }) }, 'Copy'));
    if ((v.kind === 'text' || v.kind === 'blob') && col.c !== ROWID) acts.push(el('button', { class: 'quiet', onclick: () => send('saveValue', at) }, 'Save to file'));
    if (v.json) acts.push(el('button', { class: 'quiet', 'aria-pressed': String(!json), id: 'raw', onclick: () => { s.rawJson = !s.rawJson; panel(); document.getElementById('raw')?.focus(); } }, json ? 'Show as stored' : 'Show indented'));
    if (/integer|real|null/.test(v.kind) || (v.kind === 'text' && !v.cut && !v.invalid && v.size <= 200)) acts.push(el('button', { class: 'quiet', onclick: () => {
      s.query = { ...(s.query?.sort ? { sort: s.query.sort } : {}), filter: { column: named(col), op: v.kind === 'null' ? 'null' : '=', value: v.text || '' } };
      s.from = 0; fillFilter(); load({ first: true });
    } }, 'Filter by this'));
    const full = el('pre', { class: 'full' + (v.kind === 'blob' ? ' hex' : ''), tabindex: '0' });
    if (v.kind === 'null') full.append('NULL: this cell has no value.');
    else if (v.kind === 'missing') full.append(v.reason === 'virtual' ? `This column is computed whenever a query runs. The file holds only its formula:\n\n${v.expr}` : `This row was written before the column was added. SQLite fills in the default, which this viewer cannot work out:\n\n${v.expr}`);
    else if (v.kind === 'blob') { if (v.image) full.append(el('img', { src: v.image, alt: 'The picture stored in this cell' })); full.append(hexLines(v.hex) || 'Empty: zero bytes.'); if (v.size > v.hex.length / 2) full.append(`\n\nThe first ${fmt(v.hex.length / 2)} of ${fmt(v.size)} bytes. Copy and Save take all of them.`); }
    else if (v.kind === 'text') { full.append(json ? v.json : v.text || 'Empty text.'); if (v.cut) full.append(`\n\nThe first part of ${bytes(v.size)}. Copy and Save take all of it.`); if (v.invalid) full.append('\n\nSome bytes are not valid text. They appear as �.'); }
    else full.append(v.text);
    ui.panel.replaceChildren(el('header', {}, el('h2', { title: col.name }, col.name), el('span', { class: 'kind' }, kinds[v.kind]), close), acts.length ? el('div', { class: 'acts' }, acts) : '', full);
  }

  // --- Structure ------------------------------------------------------------------------------------
  function plan() {
    const p = s.plan, out = [];
    if (!p) return ui.plan.replaceChildren(...(s.planAsk && s.late ? [el('div', { class: 'empty' }, el('h2', {}, 'Not read yet'), el('p', {}, 'The structure appears here as soon as the file can be read.'))] : []));
    if (p.kind === 'view') out.push(el('p', {}, 'A view is a saved query. This viewer does not run SQL, so it shows the definition only.'));
    if (p.kind === 'virtual') out.push(el('p', {}, `A virtual table${p.module ? ` made by the ${p.module} module` : ''}. Its rows are not stored as a table in this file.`));
    if (p.problem) out.push(el('p', {}, p.problem));
    if (p.columns.length) {
      const extra = (c) => [c.pk && `primary key${p.columns.filter((x) => x.pk).length > 1 ? ` (${c.pk})` : ''}`, c.alias && 'row id', c.notNull && 'not null', c.unique && 'unique', c.dflt && `default ${c.dflt}`, c.collate && `collate ${c.collate}`, c.generated && `${c.generated}: ${c.expr}`].filter(Boolean).join(', ');
      out.push(el('h2', {}, `Columns (${fmt(p.columns.length)})`), el('table', {}, el('thead', {}, el('tr', {}, ...['Name', 'Type', 'Details'].map((x) => el('th', { scope: 'col' }, x)))),
        el('tbody', {}, p.columns.map((c) => el('tr', {}, el('td', { class: 'name' }, c.name), el('td', {}, c.type), el('td', {}, extra(c)))))));
    }
    const list = (title, items, empty) => { if (items.length) out.push(el('h2', {}, `${title} (${items.length})`), ...items.map((x) => el('pre', {}, x.sql || `${x.name}\n${empty}`))); };
    list('Indexes', p.indexes, 'Made by SQLite for a UNIQUE or PRIMARY KEY rule.');
    list('Triggers', p.triggers, '');
    if (p.sql) out.push(el('h2', {}, 'Definition'), el('pre', {}, p.sql));
    ui.plan.replaceChildren(...out);
  }

  send('open');
})();
