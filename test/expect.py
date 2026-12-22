"""Writes what SQLite reads from an existing database, in the form compare.js expects.

  python3 test/expect.py <database> <out.json> [live]

The database is opened read-only. Without "live" it is also treated as immutable, so SQLite makes no -shm file.
"""
import json, sqlite3, sys, urllib.parse
from make_random import Text, enc, q


def expected(db, name):
    x = db.execute
    meta = [[m[1].decode(), m[2].decode(), m[5], {0: None, 2: "virtual", 3: "stored"}[m[6]]] for m in x(f"PRAGMA table_xinfo({q(name)})")]
    without = name != "sqlite_schema" and bool(x("SELECT wr FROM pragma_table_list WHERE name = ?", [name]).fetchone()[0])
    low = [m[0].lower() for m in meta]
    rid = None if without else next((r for r in ("rowid", "_rowid_", "oid") if r not in low), None)
    order = f" ORDER BY {rid}" if rid else ""
    if without:
        pk = next(i[1].decode() for i in x(f"PRAGMA index_list({q(name)})").fetchall() if i[3] == b"pk")
        order = " ORDER BY " + ", ".join(f"{q(i[2].decode())} COLLATE {i[4].decode()}{' DESC' if i[3] else ''}" for i in x(f"PRAGMA index_xinfo({q(pk)})").fetchall() if i[5])
    rows = x(f"SELECT {', '.join(q(m[0]) for m in meta)}{', ' + rid if rid else ''} FROM {q(name)}{'' if without else ' NOT INDEXED'}{order}").fetchall()
    return {"columns": meta, "without": without, "ids": [str(r[-1]) for r in rows] if rid else None, "rows": [[enc(v) for v in r[:len(meta)]] for r in rows]}


if __name__ == "__main__":
    path, out = sys.argv[1:3]
    db = sqlite3.connect("file:" + urllib.parse.quote(path) + "?mode=ro" + ("" if "live" in sys.argv else "&immutable=1"), uri=True)
    db.text_factory = Text
    names = [r[0].decode() for r in db.execute("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0")]
    tables = {}
    for n in names + ["sqlite_schema"]:
        try:
            tables[n] = expected(db, n)
        except (sqlite3.DatabaseError, UnicodeDecodeError) as e:
            print("SQLite cannot read", n, "in", path, "-", e)
    with open(out, "w") as f:
        json.dump({"tables": tables, "wal": False}, f)
