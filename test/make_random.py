"""Makes random SQLite databases and writes down what SQLite itself reads from them.

  python3 test/make_random.py <dir> <first seed> <count>

For seed N: <dir>/N.db (and perhaps N.db-wal) and <dir>/N.json, the expected content. Every value is
written with its type: null, ["i", digits], ["r", hex float], ["t", hex of UTF-8], ["b", hex].
The databases come from Python's sqlite3 module, so the reader is checked against files and answers
it had no part in.
"""
import json, os, random, shutil, sqlite3, struct, sys

NAMES = ["id", "name", "Value", "order", "select x", "a\"b", "naïve", "日本", "desc", "key", "c]d", "rowid", "x y", "`t`", "oid", "_rowid_", "ts", "%", "it's"]
TYPES = ["", "INTEGER", "INT", "BIGINT", "TEXT", "VARCHAR(20)", "REAL", "DOUBLE PRECISION", "FLOAT", "BLOB", "NUMERIC", "DECIMAL(10, 2)",
         "BOOLEAN", "DATETIME", "CHARACTER(5)", "UNSIGNED BIG INT", "FLOATING POINT", "STRING", "ANY", "json", "REAL_BLOB", "\"TEXT\"", "[my type]", "'REAL'"]
COLL = ["", "", "", " COLLATE NOCASE", " COLLATE RTRIM", " COLLATE BINARY"]


def quote(rnd, n):
    if n.isascii() and n.isalpha() and n.upper() not in ("ORDER", "SELECT") and rnd.random() < 0.6:
        return n
    style = rnd.randrange(3)
    if style == 0 and "]" not in n:
        return "[" + n + "]"
    if style == 1:
        return "`" + n.replace("`", "``") + "`"
    return '"' + n.replace('"', '""') + '"'


def text(rnd, big):
    k = rnd.random()
    if k < 0.1:
        return ""
    if k < 0.2:
        return str(rnd.randrange(-1000, 1000))
    if k < 0.25:
        return rnd.choice(["1e3", " 12 ", "0x10", "-5.50", "1.", ".5", "NaN", "inf", "+7", "9223372036854775808", "007"])
    n = rnd.choice([1, 3, 8, 20, 60]) if rnd.random() < 0.93 else rnd.randrange(big)
    alphabet = rnd.choice(["abcXYZ ", "aA bB", "é日本語ß", "🙂🚀a", "\n\t,\"'x", "a\0b"])
    return "".join(rnd.choice(alphabet) for _ in range(n)) + " " * rnd.choice([0, 0, 0, 2])


def value(rnd, big):
    k = rnd.random()
    if k < 0.12:
        return None
    if k < 0.45:
        return rnd.choice([0, 1, -1, rnd.randrange(-128, 128), rnd.randrange(-32768, 32768), rnd.randrange(-2**23, 2**23), rnd.randrange(-2**31, 2**31),
                           rnd.randrange(-2**47, 2**47), rnd.randrange(-2**63, 2**63), 2**63 - 1, -2**63, 2**53 + 1, 2**47, -2**47 - 1])
    if k < 0.6:
        return rnd.choice([0.0, -0.0, 1.0, 0.1, 1e300, -1e-300, 5e-324, float("inf"), float("-inf"), 3.0e15, 2.0**52, 2.0**51, 2.0**63, 1e19, rnd.random(), rnd.uniform(-1e6, 1e6),
                           float(rnd.randrange(-10**6, 10**6)), struct.unpack("<d", struct.pack("<Q", rnd.getrandbits(62)))[0]])
    if k < 0.87:
        return text(rnd, big)
    n = rnd.choice([0, 1, 4, 16, 40]) if rnd.random() < 0.93 else rnd.randrange(big)
    return rnd.randbytes(n)


def default(rnd):
    return rnd.choice(["5", "-5", "+5", "5.0", "-5.0", "1.5e3", "-1e3", "0x1F", "007", "'text'", "'12'", "' 12 '", "'1e3'", "'1.50'", "\"quoted\"", "bare", "NULL", "TRUE", "false",
                       "x'00ff'", "(7)", "(-7)", "('p')", "9223372036854775807", "-9223372036854775808", "9223372036854775808", "99999999999", "''", "- 3", "((2))", "'it''s'", "1.0", "0.1",
                       "12345678901234567890", "1e400", "-0.0", "-'5'", "5.", ".5"])


class Text(bytes):
    """TEXT as its UTF-8 bytes, valid or not, told apart from a BLOB."""


def enc(v):
    if v is None:
        return None
    if isinstance(v, Text):
        return ["t", bytes(v).hex()]
    if isinstance(v, int):
        return ["i", str(v)]
    if isinstance(v, float):
        return ["r", struct.pack(">d", v).hex()]
    if isinstance(v, str):
        return ["t", v.encode("utf-8", "surrogatepass").hex()]
    return ["b", bytes(v).hex()]


def q(n):
    return '"' + n.replace('"', '""') + '"'


def make(folder, seed):
    rnd = random.Random(seed)
    path = os.path.join(folder, f"{seed}.db")
    work = path + ".work"
    db = sqlite3.connect(work, isolation_level=None)
    x = lambda s, *a: db.execute(s, *a)
    encoding = rnd.choice(["UTF-8", "UTF-8", "UTF-8", "UTF-16le", "UTF-16be"])
    page = rnd.choice([512, 512, 1024, 2048, 4096, 4096, 8192, 16384, 32768, 65536])
    x(f"PRAGMA page_size={page}")
    x(f"PRAGMA encoding='{encoding}'")
    x(f"PRAGMA auto_vacuum={rnd.choice([0, 0, 1, 2])}")
    if rnd.random() < 0.15:
        x("PRAGMA legacy_file_format=1")
        try: db.setconfig(sqlite3.SQLITE_DBCONFIG_LEGACY_FILE_FORMAT, True)
        except AttributeError: pass
    wal = rnd.random() < 0.4
    if wal:
        x("PRAGMA journal_mode=WAL")
        x(f"PRAGMA wal_autocheckpoint={rnd.choice([0, 5, 1000])}")
    big = min(page * 6, 60000)
    tables = {}
    for k in range(rnd.randrange(1, 5)):
        name = f"t{k}" if rnd.random() < 0.7 else rnd.choice(["Order Items", "naïve", "a\"b", "select", "x.y", "[z", "it's"]) + str(k)
        names = rnd.sample(NAMES, rnd.randrange(1, 9)) + ([f"c{i}" for i in range(rnd.choice([0, 0, 0, 30, 150]))])
        without = rnd.random() < 0.3
        strict = rnd.random() < 0.12
        cols, meta, comments = [], [], ["", "", " /* c, ) */ ", " -- x ( ' \n "]
        inline = None if without and rnd.random() < 0.6 else (rnd.randrange(len(names)) if rnd.random() < 0.5 or without else None)
        for i, n in enumerate(names):
            ty = rnd.choice(["INT", "INTEGER", "REAL", "TEXT", "BLOB", "ANY"]) if strict else rnd.choice(TYPES)
            d = quote(rnd, n) + " " + rnd.choice(comments) + ty
            gen = None
            if i == inline:
                if rnd.random() < 0.6 or without:
                    ty = rnd.choice(["INTEGER", "integer", "INTEGER", "INT", "\"INTEGER\"", "TEXT"]) if not strict else rnd.choice(["INTEGER", "TEXT"])
                    d = quote(rnd, n) + " " + ty
                d += rnd.choice([" PRIMARY KEY", " PRIMARY KEY DESC", " PRIMARY KEY ASC", " CONSTRAINT pk PRIMARY KEY ON CONFLICT REPLACE"])
                if ty in ("INTEGER", "integer") and d.endswith("PRIMARY KEY") and not without and rnd.random() < 0.3:
                    d += " AUTOINCREMENT"
            elif i > 0 and rnd.random() < 0.08:
                gen = rnd.choice(["VIRTUAL", "STORED", ""])
                d += rnd.choice([" GENERATED ALWAYS AS (", " AS ("]) + rnd.choice([q(meta[0][0]) + " || 'x'", "1 + 2", "4.0", "coalesce(" + q(meta[0][0]) + ", ')')"]) + ") " + gen
                gen = gen or "VIRTUAL"
            else:
                if rnd.random() < 0.15:
                    d += rnd.choice([" DEFAULT 5", " DEFAULT ('a, b')", " NOT NULL DEFAULT ''" if not strict else "", " CHECK (1 < 2)", " REFERENCES t0(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED"])
            d += rnd.choice(COLL)
            cols.append(d); meta.append([n, gen])
        extra = []
        plain = [m[0] for m in meta if not m[1]]
        if inline is None and (without or rnd.random() < 0.3):
            keys = [rnd.choice(plain) for _ in range(rnd.randrange(1, 4))]
            extra.append("PRIMARY KEY (" + ", ".join(quote(rnd, c) + rnd.choice(COLL) + rnd.choice(["", " DESC", " ASC"]) for c in keys) + ")")
        if rnd.random() < 0.2:
            extra.append("CHECK (1 = 1)")
        opts = ([rnd.choice(["WITHOUT ROWID", "without /* */ rowid"])] if without else []) + (["STRICT"] if strict else [])
        sql = f"CREATE TABLE {quote(rnd, name)}{rnd.choice(comments)}(" + ",\n ".join(cols + extra) + ")" + ", ".join(opts)
        try:
            x(sql)
        except sqlite3.OperationalError as e:
            if os.environ.get("VERBOSE"): print(seed, e, sql)
            continue
        tables[name] = meta
        fill(rnd, x, name, meta, big, rnd.choice([0, 1, 3, 40, 40, 300, 1500]) // (1 + len(names) // 20), strict)
        # Columns added later: earlier rows do not have them.
        for j in range(rnd.choice([0, 0, 1, 3])):
            ty = rnd.choice(["INT", "REAL", "TEXT", "ANY"]) if strict else rnd.choice(TYPES)
            n = f"added {j}"
            d = default(rnd) if rnd.random() < 0.8 else None
            try:
                x(f"ALTER TABLE {q(name)} ADD COLUMN {q(n)} {ty}" + (f" DEFAULT {d}" if d else "") + (rnd.choice(["", " NOT NULL"]) if d and d != "NULL" else ""))
                meta.append([n, None])
            except sqlite3.OperationalError as e:
                if os.environ.get("VERBOSE"): print(seed, e)
            fill(rnd, x, name, meta, big, rnd.choice([0, 1, 20]), strict)
        if rnd.random() < 0.4:
            try: x(f"DELETE FROM {q(name)} WHERE length(quote({q(names[0])})) % 3 = 0")
            except sqlite3.OperationalError: pass
        if rnd.random() < 0.15 and len(plain) > 2:
            try:
                x(f"ALTER TABLE {q(name)} DROP COLUMN {q(plain[-1])}")
                meta[:] = [m for m in meta if m[0] != plain[-1]]
            except sqlite3.OperationalError: pass
        for m in plain[:3]:
            if m in [y[0] for y in meta] and rnd.random() < 0.5 and not os.environ.get("NO_INDEXES"):
                try: x(f"CREATE INDEX {q('ix_' + name + m)} ON {q(name)}({q(m)}{rnd.choice(COLL)}{rnd.choice(['', '', ' DESC'])}){rnd.choice(['', '', '', ' WHERE 1'])}")
                except sqlite3.OperationalError: pass
    if rnd.random() < 0.2:
        x("CREATE VIEW v AS SELECT 1 AS one")
    if rnd.random() < 0.2:
        x("ANALYZE")
    if rnd.random() < 0.1 and not wal:
        x("VACUUM")
    # In WAL mode, change some rows again so newer copies of pages lie only in the log.
    if wal and tables:
        for name, meta in tables.items():
            fill(rnd, x, name, meta, big, 20, False)
    db.text_factory = str
    expected = lambda s: (setattr(db, "text_factory", Text), x(s).fetchall(), setattr(db, "text_factory", str))[1]
    out = {"encoding": encoding, "page": page, "wal": wal, "tables": {}}
    for name in list(tables) + ["sqlite_schema"]:
        meta = x(f"PRAGMA table_xinfo({q(name)})").fetchall()
        cols = [m[1] for m in meta]
        low = [c.lower() for c in cols]
        rid = next((r for r in ("rowid", "_rowid_", "oid") if r not in low), None)
        has = name == "sqlite_schema" or not x("SELECT wr FROM pragma_table_list WHERE name = ?", [name]).fetchone()[0]
        sel = ", ".join(q(c) for c in cols)
        order = f" ORDER BY {rid}" if has and rid else ""
        if not has:
            pk = next(i[1] for i in x(f"PRAGMA index_list({q(name)})").fetchall() if i[3] == "pk")
            order = " ORDER BY " + ", ".join(f"{q(i[2])} COLLATE {i[4]}{' DESC' if i[3] else ''}" for i in x(f"PRAGMA index_xinfo({q(pk)})").fetchall() if i[5])
        rows = expected(f"SELECT {sel} FROM {q(name)}" + order)
        ids = [r[0] for r in x(f"SELECT {rid} FROM {q(name)}{order}")] if has and rid else None
        t = out["tables"][name] = {"columns": [[m[1], m[2], m[5], {0: None, 2: "virtual", 3: "stored"}[m[6]]] for m in meta], "without": not has, "ids": ids and [str(i) for i in ids],
                                   "rows": [[enc(v) for v in r] for r in rows]}
        # Sorted, as SQLite sorts: the position of every row.
        t["sorts"] = []
        if has and rid and rows and name != "sqlite_schema":
            at = {i: k for k, i in enumerate(ids)}
            for c in rnd.sample([m for m in meta if m[6] != 2], min(3, len([m for m in meta if m[6] != 2]))):
                got = [at[r[0]] for r in x(f"SELECT {rid} FROM {q(name)} ORDER BY {q(c[1])}, {rid}")]
                t["sorts"].append([cols.index(c[1]), got])
            t["filters"] = filters(rnd, x, name, rid, meta, rows, at)
    # Copies: the state another program would see while this one still has the database open.
    shutil.copyfile(work, path)
    if os.path.exists(work + "-wal"):
        shutil.copyfile(work + "-wal", path + "-wal")
    db.close()
    for s in ("", "-wal", "-shm", "-journal"):
        if os.path.exists(work + s): os.remove(work + s)
    with open(os.path.join(folder, f"{seed}.json"), "w") as f:
        json.dump(out, f)


def fill(rnd, x, name, meta, big, count, strict):
    cols = [m[0] for m in meta if not m[1]]
    x("BEGIN")
    for _ in range(count):
        use = cols if rnd.random() < 0.8 else rnd.sample(cols, rnd.randrange(1, len(cols) + 1))
        vals = [value(rnd, big) for _ in use]
        for _try in range(4):
            try:
                x(f"INSERT INTO {q(name)}({', '.join(map(q, use))}) VALUES({', '.join('?' * len(use))})", vals)
                break
            except (sqlite3.IntegrityError, sqlite3.OperationalError, sqlite3.DataError):
                vals = [rnd.choice([rnd.randrange(-10**6, 10**6), "v%d" % rnd.randrange(10**6), None]) for _ in use]
    try: x(rnd.choice(["COMMIT", "COMMIT", "COMMIT", "ROLLBACK"]) if count > 100 else "COMMIT")
    except sqlite3.OperationalError: pass          # already ended by a conflict


def filters(rnd, x, name, rid, meta, rows, at):
    """What each filter should find, worked out by SQLite from the documented rule."""
    out = []
    stored = [i for i, m in enumerate(meta) if m[6] != 2]
    for _ in range(5):
        i = rnd.choice(stored)
        c = q(meta[i][1])
        v = rnd.choice(rows)[i]
        if isinstance(v, Text): v = bytes(v).decode("utf-8", "replace")
        want = rnd.choice(["5", "a", "A", "1", "-", "v", "0.1", "é", " ", "x'"]) if v is None or isinstance(v, (bytes, float)) else str(v)[:rnd.choice([1, 2, 3, 50, 1000])]
        if "\0" in want or not want: want = "a"
        op = rnd.choice(["=", "!=", "<", "<=", ">", ">=", "contains", "lacks", "null", "notnull"])
        num = x("SELECT CASE WHEN typeof(+n) IN ('integer','real') THEN n END FROM (SELECT CAST(? AS TEXT) AS n)", [want]).fetchone()[0]
        db_num = None
        try:
            t = want.strip(" \t\n\v\f\r")
            if t and "_" not in t and t.lower().lstrip("+-") not in ("nan", "inf", "infinity"):
                try: db_num = int(t) if -2**63 <= int(t) < 2**63 else float(t)
                except ValueError: db_num = float(t)
        except ValueError:
            pass
        if op in ("null", "notnull"):
            sql, args = f"{c} IS {'NOT ' if op == 'notnull' else ''}NULL", []
        elif op in ("contains", "lacks"):
            # Reals are matched against the text shown, which SQL cannot produce; leave tables with them out.
            if any(isinstance(r[i], float) for r in rows): continue
            hit = f"(typeof({c}) IN ('text','integer') AND instr(lower(CAST({c} AS TEXT)), lower(?)) > 0)"
            if any(isinstance(r[i], Text) and b"\0" in r[i] for r in rows): continue
            sql, args = (hit if op == "contains" else f"{c} IS NOT NULL AND NOT {hit}"), [want]
        else:
            o = "=" if op == "!=" else op
            hit = f"((typeof({c}) IN ('integer','real') AND ? IS NOT NULL AND +{c} {o} ?) OR (typeof({c}) = 'text' AND CAST(CAST({c} AS TEXT) AS BLOB) {o} CAST(? AS BLOB)))"
            sql, args = (hit if op != "!=" else f"{c} IS NOT NULL AND NOT {hit}"), [db_num, db_num, want]
            # Bytes of UTF-16 text do not sort by character.
            if x("PRAGMA encoding").fetchone()[0] != "UTF-8" and o != "=": continue
        got = [at[r[0]] for r in x(f"SELECT {rid} FROM {q(name)} WHERE {sql} ORDER BY {rid}", args)]
        out.append([i, op, want, got])
    return out


if __name__ == "__main__":
    folder, first, count = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
    for s in range(first, first + count):
        make(folder, s)
