'use strict';
// Reads the CREATE statements kept in sqlite_schema: enough of SQLite's grammar to know, for every
// table, which stored field belongs to which column and what a missing field stands for.
// Anything unexpected throws; the caller then shows stored fields without names instead of guessing.



const SPACE = /[ \t\n\f\r]/;
const ID_START = /[A-Za-z_\u0080-\uffff]/;
const ID_PART = /[A-Za-z0-9_$\u0080-\uffff]/;

// Keywords that can never be a bare name (SQLite lets all others fall back to a name).
const RESERVED = new Set(('ADD ALL ALTER AND AS AUTOINCREMENT BETWEEN CASE CHECK COLLATE COMMIT CONSTRAINT CREATE DEFAULT ' +
  'DEFERRABLE DELETE DISTINCT DROP ELSE ESCAPE EXISTS FOREIGN FROM GROUP HAVING IN INDEX INSERT INTO IS ISNULL JOIN LIMIT ' +
  'NOT NOTHING NOTNULL NULL ON OR ORDER PRIMARY REFERENCES RETURNING SELECT SET TABLE THEN TO TRANSACTION UNIQUE UPDATE USING ' +
  'VALUES WHEN WHERE').split(' '));

// Tokens: { k: 'id' | 'quoted' | 'string' | 'number' | 'blob' | 'op', v, at, end }.
function tokenize(sql) {
  const out = [];
  let i = 0;
  const add = (k, v, at) => out.push({ k, v, at, end: i });
  while (i < sql.length) {
    const c = sql[i], at = i;
    if (SPACE.test(c)) { i++; continue; }
    if (c === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); i = e < 0 ? sql.length : e + 1; continue; }
    if (c === '/' && sql[i + 1] === '*') { const e = sql.indexOf('*/', i + 2); i = e < 0 ? sql.length : e + 2; continue; }
    if (c === "'" || c === '"' || c === '`') {
      let v = '';
      for (i++; ; i++) {
        if (i >= sql.length) throw new Error('unfinished quote');
        if (sql[i] === c) { if (sql[i + 1] !== c) break; i++; }
        v += sql[i];
      }
      i++;
      add(c === "'" ? 'string' : 'quoted', v, at);
    } else if (c === '[') {
      const e = sql.indexOf(']', i);
      if (e < 0) throw new Error('unfinished quote');
      i = e + 1;
      add('quoted', sql.slice(at + 1, e), at);
    } else if (/[xX]/.test(c) && sql[i + 1] === "'") {
      const m = /^[xX]'([0-9a-fA-F]*)'/.exec(sql.slice(i));
      if (!m || m[1].length % 2) throw new Error('bad blob');
      i += m[0].length;
      add('blob', m[1], at);
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(sql[i + 1] || ''))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|(?:[0-9][0-9_]*(?:\.[0-9_]*)?|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9][0-9_]*)?)/.exec(sql.slice(i));
      i += m[0].length;
      add('number', m[0].replace(/_/g, ''), at);
    } else if (ID_START.test(c)) {
      while (i < sql.length && ID_PART.test(sql[i])) i++;
      add('id', sql.slice(at, i), at);
    } else { i++; add('op', c, at); }
  }
  return out;
}

class Parser {
  constructor(sql) { this.sql = sql; this.t = tokenize(sql); this.p = 0; }
  get cur() { return this.t[this.p]; }
  word(o = 0) { const t = this.t[this.p + o]; return t?.k === 'id' ? t.v.toUpperCase() : null; }
  is(...words) { return words.every((w, i) => this.word(i) === w); }
  take(...words) { if (!this.is(...words)) return false; this.p += words.length; return true; }
  op(v) { return this.cur?.k === 'op' && this.cur.v === v; }
  takeOp(v) { if (!this.op(v)) return false; this.p++; return true; }
  need(ok, what) { if (!ok) throw new Error(`expected ${what}`); }
  isName() { const t = this.cur; return !!t && (t.k === 'quoted' || t.k === 'string' || (t.k === 'id' && !RESERVED.has(t.v.toUpperCase()))); }
  name() { this.need(this.isName(), 'a name'); return this.t[this.p++].v; }
  // Skips a balanced ( ... ), returning the tokens inside.
  parens() {
    this.need(this.takeOp('('), '(');
    const from = this.p;
    for (let depth = 1; ; this.p++) {
      this.need(this.cur, ')');
      if (this.op('(')) depth++;
      else if (this.op(')') && !--depth) break;
    }
    return this.t.slice(from, this.p++);
  }
  text(tokens) { return tokens.length ? this.sql.slice(tokens[0].at, tokens[tokens.length - 1].end) : ''; }
}

// https://www.sqlite.org/datatype3.html section 3.1, scanned the way SQLite does.
function affinity(type) {
  if (!type) return 'BLOB';
  const s = type.toUpperCase();
  if (s.includes('INT')) return 'INTEGER';     // wins wherever it stands
  let aff = 'NUMERIC';
  for (let i = 0; i < s.length; i++) {
    const four = s.slice(i, i + 4);
    if (four === 'CHAR' || four === 'CLOB' || four === 'TEXT') aff = 'TEXT';
    else if (four === 'BLOB' && (aff === 'NUMERIC' || aff === 'REAL')) aff = 'BLOB';
    else if ((four === 'REAL' || four === 'FLOA' || four === 'DOUB') && aff === 'NUMERIC') aff = 'REAL';
  }
  return aff;
}

const COLUMN_END = new Set(['CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'AS']);

function conflict(p) { if (p.take('ON', 'CONFLICT')) p.name(); }

function references(p) {
  p.name();
  if (p.op('(')) p.parens();
  for (;;) {
    if (p.take('ON')) {
      p.need(p.take('DELETE') || p.take('UPDATE'), 'DELETE or UPDATE');
      if (p.take('SET')) p.need(p.take('NULL') || p.take('DEFAULT'), 'NULL or DEFAULT');
      else if (!p.take('NO', 'ACTION')) p.name();
    } else if (p.take('MATCH')) p.name();
    else break;
  }
  deferrable(p);
}

function deferrable(p) {
  if (p.is('NOT', 'DEFERRABLE')) p.p++;
  if (p.take('DEFERRABLE') && p.take('INITIALLY')) p.name();
}

function defaultTokens(p) {
  if (p.op('(')) return p.parens();
  const from = p.p;
  while (p.op('+') || p.op('-')) p.p++;
  p.need(p.cur && p.cur.k !== 'op', 'a default value');
  p.p++;
  return p.t.slice(from, p.p);
}

function column(p) {
  const col = { name: p.name(), type: '', notNull: false, pk: 0, unique: false, collate: null, generated: null, dflt: null, dfltSql: null };
  // The type is every name up to the first constraint, with an optional (n) or (n, m).
  const from = p.p;
  while (p.isName() && !COLUMN_END.has(p.word())) p.p++;
  if (p.p > from) {
    let to = p.p;
    if (p.word(-1) === 'ALWAYS' && p.word(-2) === 'GENERATED' && p.is('AS')) to -= 2;
    else if (p.op('(')) { p.parens(); to = p.p; }
    col.type = p.text(p.t.slice(from, to));
    if (to - from === 1 && p.t[from].k !== 'id') col.type = p.t[from].v;
    // Quoted or not: SQLite compares the unquoted word when it looks for INTEGER.
    col.plainType = to - from === 1 ? p.t[from].v.toUpperCase() : null;
  }
  for (;;) {
    if (p.take('CONSTRAINT')) p.name();
    else if (p.take('PRIMARY', 'KEY')) {
      col.pk = 1;
      if (p.take('DESC')) col.pkDesc = true; else p.take('ASC');
      conflict(p);
      if (p.take('AUTOINCREMENT')) col.autoincrement = true;
    } else if (p.take('NOT', 'NULL')) { col.notNull = true; conflict(p); }
    else if (p.take('NULL')) conflict(p);
    else if (p.take('UNIQUE')) { col.unique = true; conflict(p); }
    else if (p.take('CHECK')) { p.parens(); conflict(p); }
    else if (p.take('DEFAULT')) { col.dflt = defaultTokens(p); col.dfltSql = p.text(col.dflt); }
    else if (p.take('COLLATE')) col.collate = p.name();
    else if (p.take('REFERENCES')) references(p);
    else if (p.is('NOT', 'DEFERRABLE') || p.is('DEFERRABLE')) deferrable(p);
    else if (p.take('GENERATED', 'ALWAYS', 'AS') || p.take('AS')) {
      col.expr = p.text(p.parens());
      col.generated = p.take('STORED') ? 'stored' : 'virtual';
      p.take('VIRTUAL');
    } else break;
  }
  return col;
}

// Columns of PRIMARY KEY(...) or an index: [{ name | expr, collate, desc }].
function keyColumns(p, tokens) {
  const out = [];
  let part = [], depth = 0;
  const flush = () => {
    const item = { name: null, collate: null, desc: false };
    let t = part;
    const word = (x) => (x?.k === 'id' ? x.v.toUpperCase() : null);
    if (word(t[t.length - 1]) === 'AUTOINCREMENT' && t.length > 1) t = t.slice(0, -1);
    if (t.length > 3 && word(t[t.length - 2]) === 'NULLS') t = t.slice(0, -2);
    if (t.length > 1 && (word(t[t.length - 1]) === 'DESC' || word(t[t.length - 1]) === 'ASC')) { item.desc = word(t[t.length - 1]) === 'DESC'; t = t.slice(0, -1); }
    while (t.length > 2 && word(t[t.length - 2]) === 'COLLATE') { item.collate ??= t[t.length - 1].v; t = t.slice(0, -2); }
    while (t.length > 2 && t[0].k === 'op' && t[0].v === '(' && t[t.length - 1].v === ')') t = t.slice(1, -1);
    if (t.length === 1 && t[0].k !== 'op' && t[0].k !== 'number' && t[0].k !== 'blob') item.name = t[0].v;
    else item.expr = p.text(t);
    out.push(item);
    part = [];
  };
  for (const t of tokens) {
    if (t.k === 'op' && t.v === '(') depth++;
    if (t.k === 'op' && t.v === ')') depth--;
    if (t.k === 'op' && t.v === ',' && !depth) flush(); else part.push(t);
  }
  if (part.length) flush();
  return out;
}

// SQLite folds only A-Z in names.
const lower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

function parseTable(sql) {
  const p = new Parser(sql);
  p.need(p.take('CREATE'), 'CREATE');
  p.take('TEMP') || p.take('TEMPORARY');
  p.need(p.take('TABLE'), 'TABLE');
  p.take('IF', 'NOT', 'EXISTS');
  p.name();
  if (p.takeOp('.')) p.name();
  p.need(p.takeOp('('), '(');
  const columns = [];
  let key = null;
  const constraint = () => {
    if (p.take('CONSTRAINT')) p.name();
    else if (p.take('PRIMARY', 'KEY')) { key = keyColumns(p, p.parens()); conflict(p); }
    else if (p.take('UNIQUE')) { p.parens(); conflict(p); }
    else if (p.take('CHECK')) { p.parens(); conflict(p); }
    else if (p.take('FOREIGN', 'KEY')) { p.parens(); p.need(p.take('REFERENCES'), 'REFERENCES'); references(p); }
    else return false;
    return true;
  };
  columns.push(column(p));
  let inConstraints = false;
  while (!p.op(')')) {
    p.need(p.cur, ')');
    const comma = p.takeOp(',');
    if (constraint()) { inConstraints = true; continue; }
    p.need(comma && !inConstraints, 'a comma or )');
    columns.push(column(p));
  }
  p.p++;
  let withoutRowid = false, strict = false;
  while (p.cur) {
    if (p.take('WITHOUT')) { p.need(lower(p.name()) === 'rowid', 'ROWID'); withoutRowid = true; }
    else if (p.take('STRICT')) strict = true;
    else if (p.takeOp(';')) continue;
    else p.need(p.takeOp(','), 'the end');
  }
  for (const c of columns) {
    c.affinity = strict && c.plainType === 'ANY' ? 'BLOB' : affinity(c.type);
  }
  const find = (name) => {
    const at = columns.findIndex((c) => lower(c.name) === lower(name));
    if (at < 0) throw new Error(`no column ${name}`);
    return at;
  };
  // PRIMARY KEY on a column is the same as a key of that one column, except that DESC there keeps
  // INTEGER PRIMARY KEY from being the row id.
  let alias = -1;
  const inline = columns.findIndex((c) => c.pk);
  if (key) {
    key = key.map((k) => { if (!k.name) throw new Error('expression in PRIMARY KEY'); return { col: find(k.name), collate: k.collate, desc: k.desc }; });
    if (key.length === 1 && columns[key[0].col].plainType === 'INTEGER') alias = key[0].col;
  } else if (inline >= 0) {
    key = [{ col: inline, collate: null, desc: !!columns[inline].pkDesc }];
    if (columns[inline].plainType === 'INTEGER' && !columns[inline].pkDesc) alias = inline;
  }
  if (withoutRowid) {
    alias = -1;
    if (!key) throw new Error('WITHOUT ROWID needs a PRIMARY KEY');
  }
  // Where each column lies in the record. Virtual columns are not stored at all.
  const order = [];
  if (withoutRowid) {
    // A column repeated in the key with the same collation is kept once.
    key = key.filter((k, i) => {
      k.order = lower(k.collate || columns[k.col].collate || 'BINARY');
      return !key.slice(0, i).some((u) => u.col === k.col && u.order === k.order);
    });
    for (const k of key) order.push(k.col);
    columns.forEach((c, i) => { if (c.generated !== 'virtual' && !order.includes(i)) order.push(i); });
  } else columns.forEach((c, i) => { if (c.generated !== 'virtual') order.push(i); });
  columns.forEach((c, i) => { c.field = c.generated === 'virtual' ? -1 : order.indexOf(i); });
  for (const c of columns) c.pk = 0;
  key?.forEach((k, i) => { columns[k.col].pk ||= i + 1; });
  if (alias >= 0) columns[alias].alias = true;
  return { columns, withoutRowid, strict, key, alias };
}

function parseIndex(sql) {
  const p = new Parser(sql);
  p.need(p.take('CREATE'), 'CREATE');
  const unique = p.take('UNIQUE');
  p.need(p.take('INDEX'), 'INDEX');
  p.take('IF', 'NOT', 'EXISTS');
  p.name();
  if (p.takeOp('.')) p.name();
  p.need(p.take('ON'), 'ON');
  p.name();
  const columns = keyColumns(p, p.parens());
  return { unique, columns, partial: p.is('WHERE') };
}

// --- Default values -------------------------------------------------------------------------------
// Rows written before ALTER TABLE ... ADD COLUMN lack the new fields; SQLite then uses the default.
// Only constant defaults can be added that way. Returns undefined when it is not one of those.

const NUMBER = /^[ \t\n\v\f\r]*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)[ \t\n\v\f\r]*$/;
const MIN = -(2n ** 63n), MAX = 2n ** 63n - 1n;

function toNumber(text) {
  const m = NUMBER.exec(text);
  if (!m) return null;
  if (/^[+-]?\d+$/.test(m[1])) {
    const v = BigInt(m[1].replace('+', ''));
    if (v >= MIN && v <= MAX) return v;
  }
  return Number(m[1]);
}

// %!.15g, the form SQLite uses when it turns a REAL into TEXT.
function realText(v) {
  if (v === Infinity) return 'Inf';
  if (v === -Infinity) return '-Inf';
  if (v === 0) return '0.0';
  const [m, e] = v.toExponential(14).split('e');
  const exp = Number(e), sign = m[0] === '-' ? '-' : '', digits = m.replace('-', '').replace('.', '').replace(/0+$/, '');
  if (exp < -4 || exp >= 15) return `${sign}${digits[0]}.${digits.slice(1) || '0'}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  const whole = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
  return `${sign}${whole}.${digits.slice(exp + 1) || '0'}`;
}

function whole(v) {                    // a REAL that NUMERIC and INTEGER columns keep as an integer
  return Number.isInteger(v) && Math.abs(v) < 2 ** 63 ? BigInt(v) : v;
}

function applyAffinity(v, aff) {
  if (v === null || Buffer.isBuffer(v)) return v;
  if (aff === 'TEXT') return typeof v === 'bigint' ? String(v) : typeof v === 'number' ? realText(v) : v;
  if (aff === 'BLOB') return v;
  if (typeof v === 'string') { const n = toNumber(v); if (n !== null) v = n; }
  if (aff === 'REAL') return typeof v === 'bigint' ? Number(v) : v;
  return typeof v === 'number' ? whole(v) : v;
}

// A number as written in the schema. SQLite keeps the spelling of a fraction in a TEXT column.
function literal(sign, digits, aff) {
  let v;
  if (/^0x/i.test(digits)) { v = BigInt.asIntN(64, BigInt(digits)); if (sign) v = -v; } else v = toNumber(sign + digits);
  if (typeof v === 'bigint') return applyAffinity(v, aff);
  if (aff === 'REAL') return v || 0;                         // -0.0 becomes 0.0 here
  return aff === 'TEXT' ? sign + digits : applyAffinity(v, aff);
}

function constant(tokens, aff) {
  const word = (t) => (t?.k === 'id' ? t.v.toUpperCase() : null);
  let t = tokens;
  while (t.length > 2 && t[0].k === 'op' && t[0].v === '(' && matching(t) === t.length - 1) t = t.slice(1, -1);
  if (!t.length) return undefined;
  if (t[0].k === 'op' && t[0].v === '+') return constant(t.slice(1), aff);
  if (t[0].k === 'op' && t[0].v === '-') {
    let rest = t.slice(1);
    while (rest.length > 2 && rest[0].v === '(' && rest[0].k === 'op' && matching(rest) === rest.length - 1) rest = rest.slice(1, -1);
    if (rest.length === 1 && rest[0].k === 'number') return literal('-', rest[0].v, aff);
    let v = constant(rest, aff);
    if (typeof v === 'string') {
      v = toNumber(v);
      if (v === null) return undefined;
      if (typeof v === 'number') v = whole(v);
    }
    if (v === undefined || v === null) return v;
    if (Buffer.isBuffer(v)) return undefined;
    return applyAffinity(v === MIN ? 9223372036854775808 : -v, aff);
  }
  if (word(t[0]) === 'CAST' && t[1]?.v === '(' && matching(t.slice(1)) === t.length - 2) return undefined;
  if (t.length !== 1) return undefined;
  const { k, v } = t[0];
  if (k === 'string' || k === 'quoted') return applyAffinity(v, aff);
  if (k === 'blob') return Buffer.from(v, 'hex');
  if (k === 'number') return literal('', v, aff);
  if (k !== 'id') return undefined;
  const w = v.toUpperCase();
  if (w === 'NULL') return null;
  if (w === 'TRUE' || w === 'FALSE') return applyAffinity(w === 'TRUE' ? 1n : 0n, aff);
  if (w.startsWith('CURRENT_')) return undefined;
  return applyAffinity(v, aff);
}

function matching(t) {
  let depth = 0;
  for (let i = 0; i < t.length; i++) {
    if (t[i].k !== 'op') continue;
    if (t[i].v === '(') depth++;
    if (t[i].v === ')' && !--depth) return i;
  }
  return -1;
}

module.exports = { parseTable, parseIndex, constant, affinity, realText, toNumber, lower, tokenize };
