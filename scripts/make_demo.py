"""Makes the invented database used in screenshots and page tests: a small shop for plants.  python3 scripts/make_demo.py <out.db> [events]"""
import datetime, json, random, sqlite3, struct, sys, zlib

out = sys.argv[1]
events = int(sys.argv[2]) if len(sys.argv) > 2 else 20000
rnd = random.Random(4)


def png(rgb):
    w = h = 48
    raw = b"".join(b"\0" + b"".join(bytes(int(v * (0.45 + 0.55 * (((x - 24) ** 2 + (y - 24) ** 2) < 400))) for v in rgb) for x in range(w)) for y in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


db = sqlite3.connect(out)
db.executescript("""
CREATE TABLE plants(id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL, stock INT DEFAULT 0, light TEXT CHECK(light IN ('sun', 'half shade', 'shade')), care TEXT, latin TEXT, photo BLOB);
CREATE TABLE customers(id INTEGER PRIMARY KEY, name TEXT, city TEXT COLLATE NOCASE, joined TEXT, note TEXT);
CREATE TABLE orders(id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INT REFERENCES customers(id), placed TEXT, total REAL, paid BOOLEAN);
CREATE TABLE order_items(order_id INT, plant_id INT, quantity INT NOT NULL, price REAL, line REAL GENERATED ALWAYS AS (quantity * price) VIRTUAL, PRIMARY KEY(order_id, plant_id)) WITHOUT ROWID;
CREATE TABLE sensor_log(at TEXT, bed TEXT, moisture REAL, celsius REAL, valve TEXT, message TEXT);
CREATE TABLE settings(key TEXT PRIMARY KEY, value) WITHOUT ROWID;
CREATE INDEX orders_by_customer ON orders(customer_id);
CREATE INDEX plants_by_name ON plants(name);
CREATE VIEW unpaid AS SELECT o.id, c.name, o.total FROM orders o JOIN customers c ON c.id = o.customer_id WHERE NOT o.paid;
CREATE VIRTUAL TABLE plant_search USING fts5(name, latin);
CREATE TRIGGER take_stock AFTER INSERT ON order_items BEGIN UPDATE plants SET stock = stock - NEW.quantity WHERE id = NEW.plant_id; END;
""")
plants = [("Lady fern", "Athyrium filix-femina", 7.5, "shade"), ("Lavender", "Lavandula angustifolia", 4.25, "sun"), ("Foxglove", "Digitalis purpurea", 3.8, "half shade"), ("Japanese maple", "Acer palmatum", 89, "half shade"),
          ("Hosta", "Hosta sieboldiana", 9.9, "shade"), ("Sea holly", "Eryngium planum", 6.4, "sun"), ("Olive tree", "Olea europaea", 129.5, "sun"), ("Ivy", "Hedera helix", 3.1, "shade"), ("Rosemary", "Salvia rosmarinus", 4.5, "sun"),
          ("Witch hazel", "Hamamelis mollis", 42, "half shade"), ("Sword fern", "Polystichum munitum", 8.75, "shade"), ("Yarrow", "Achillea millefolium", 3.95, "sun"), ("Blue fescue", "Festuca glauca", 5.2, "sun"),
          ("Coral bells", "Heuchera sanguinea", 6.8, "half shade"), ("Camellia", "Camellia japonica", 34, "half shade"), ("Bay laurel", "Laurus nobilis", 27.5, "sun")]
for i, (n, l, p, s) in enumerate(plants * 6, 1):
    care = json.dumps({"soil": rnd.sample(["loam", "sand", "chalk", "clay"], 2), "water": {"summer": rnd.choice(["daily", "twice a week", "weekly"]), "winter": "monthly"}, "hardy_to_celsius": -rnd.randrange(3, 30), "barcode": 4006381333931000000 + i})
    size = ["", ", large", ", in a pot", ", hedge", ", seedling", ", standard"][(i - 1) // len(plants)]
    db.execute("INSERT INTO plants VALUES(?,?,?,?,?,?,?,?)", (i, n + size, p, rnd.randrange(400, 560), s, care, l if rnd.random() < .93 else None, png((rnd.randrange(60, 200), rnd.randrange(130, 230), rnd.randrange(60, 150))) if rnd.random() < .8 else None))
first, last, city = "Ada Bo Chen Dana Emil Farah Goran Hana Ivo Jun Kaya Lena Milo Nora Omar Pia".split(), "Alder Birk Cedar Dale Elm Forest Grove Heath Ivers Juniper Kerr Linden Moss Nettle Oakes Pine".split(), ["Oslo", "Porto", "Ghent", "Kraków", "Lyon", "Turku", "Malmö", "Graz", "東京"]
for i in range(1, 641):
    db.execute("INSERT INTO customers VALUES(?,?,?,?,?)", (i, f"{rnd.choice(first)} {rnd.choice(last)}", rnd.choice(city), f"20{rnd.randrange(19, 27)}-{rnd.randrange(1, 13):02}-{rnd.randrange(1, 29):02}", rnd.choice([None, None, "", "Rings the bell twice.\nLeave by the shed.", "Prefers email"])))
for i in range(1, 4201):
    total = 0
    for p in rnd.sample(range(1, 97), rnd.randrange(1, 4)):
        q, price = rnd.randrange(1, 6), plants[(p - 1) % 16][2]
        total += q * price
        db.execute("INSERT INTO order_items(order_id, plant_id, quantity, price) VALUES(?,?,?,?)", (i, p, q, price))
    db.execute("INSERT INTO orders(customer_id, placed, total, paid) VALUES(?,?,?,?)", (rnd.randrange(1, 641), f"2026-{rnd.randrange(1, 13):02}-{rnd.randrange(1, 29):02} {rnd.randrange(8, 20):02}:{rnd.randrange(60):02}", round(total, 2), rnd.random() < .9))
beds = [f"{side} bed {k}" for side in ("North", "South", "Glasshouse") for k in range(1, 5)]
start = datetime.datetime(2026, 6, 1, 6)


def reading(i):
    wet, warm = round(rnd.uniform(12, 60), 1), round(rnd.uniform(4, 31), 2)
    dry = wet < 24
    said = f"Soil is dry, watering for {rnd.randrange(3, 12)} minutes" if dry else "Too warm, roof window opened" if warm > 29 else "Within range"
    return (str(start + datetime.timedelta(seconds=i * 5)), beds[i % 12], wet, warm, "open" if dry else "closed", said)


db.executemany("INSERT INTO sensor_log VALUES(?,?,?,?,?,?)", map(reading, range(events)))
db.executemany("INSERT INTO settings VALUES(?,?)", [("currency", "EUR"), ("opening_hours", '{"mon":["08:00","18:00"],"sat":["09:00","14:00"],"sun":null}'), ("vat", 0.21), ("next_invoice", 90071992547409931), ("logo", png((90, 170, 110))), ("newsletter", None)])
db.execute("INSERT INTO plant_search SELECT name, latin FROM plants")
db.commit()
db.close()
