# Read-only SQLite Browser

Click a `.db`, `.sqlite` or `.sqlite3` file and see its tables. To open a database and page through it, we read only the pages of the main file that this needs, however large the file is. The strip at the bottom shows which parts those were. One exception: a `-wal` file beside the database is read in full when it opens, because its changes can only be trusted after checking it from the start. It is usually small; a 400 MB one means 400 MB of reading.

![The plants table, with the JSON of one cell opened beside it](https://raw.githubusercontent.com/footholdindex/readonly-sqlite-browser/main/listing/rows-0.1.0.png)

- **Opens at once.** A 3.7 GB database with 22 million rows showed its first 500 rows in under 0.1 seconds, after reading 147 KB ([how we measured](#speed)).
- **Never writes.** Files are opened for reading only. No `-wal`, `-shm` or journal file appears beside your database.
- **Shows what your program sees.** Committed changes that are still in the `-wal` file are included, also while another program has the database open. The view follows when the file changes.
- **Free and offline.** No account, no paid version, no ads, no network access, no native module.

Tested in VS Code 1.148 on macOS. It is plain JavaScript without a native module, so we expect it to work on Windows and Linux too, but we have not tried those, remote sessions or other editors yet.

## What you can do

- **Page through rows**, 500 at a time, or go straight to a row number, a row id or the last row.
- **Filter** any column or all of them: contains, is, is not, greater, less, NULL. You see matches while the search runs and can stop it at any time.
- **Sort** by clicking a column name. If the table has an index on just that column, we use it and read almost nothing.
- **Open a value** with Enter or a double click: long text, indented JSON with every digit of long numbers, pictures, and the bytes of a BLOB. Save it to a file if you like.
- **Copy** cells with Ctrl+C or Cmd+C. Add Shift to include the column names.
- **Export CSV** of the rows on the page. Values are written exactly as stored. If the data comes from someone you do not trust, note that a spreadsheet program may run a text such as `=HYPERLINK(...)` as a formula: import the file with its columns set to text.
- **Structure**: columns, keys, defaults, indexes, triggers and the original `CREATE` statement.

![Filtering a table of sensor readings, light theme](https://raw.githubusercontent.com/footholdindex/readonly-sqlite-browser/main/listing/filter-0.1.0.png)

For a database with another ending, or none, run **Read-only SQLite Browser: Open File…** from the Command Palette.

## Which files

Opened by default: `.db`, `.db3`, `.sqlite`, `.sqlite3`, `.sqlitedb`, `.s3db`, `.sl3`, `.vscdb`, GeoPackage `.gpkg` and `.mbtiles`.

All page sizes from 512 to 65,536 bytes, UTF-8 and UTF-16, `WITHOUT ROWID` and `STRICT` tables, auto-vacuum, columns added later with their defaults, and stored generated columns. If a program crashed in the middle of a change, you see the rows from before it, as SQLite would show them.

## What it does not do

- **No SQL and no editing.** A view is a saved query, so we show its definition, not its rows.
- **Virtual tables** such as full-text search have no rows of their own in the file. The tables they keep their data in can be opened.
- **Computed (`VIRTUAL`) columns** are not stored in the file. The cell says so and the formula is shown.
- **Encrypted databases** (SQLCipher and others) cannot be read. A damaged file gets a message that says where reading stopped.
- **Whole-table work takes time on a large file.** A filter, a count or a sort without an index has to read the table. We show how far it is.
- On file systems that hand out only whole files, such as some virtual workspaces, the limit is 256 MB.

## How we check the values

We wrote the reader ourselves from the [published file format](https://www.sqlite.org/fileformat2.html), so we compare it with SQLite itself. A test makes random databases with SQLite and compares every stored value, the order of sorted rows and the result of filters. It covers all page sizes and text encodings. Other tests read while a second process keeps writing, after a crash, and from damaged files.

If you ever see a value that differs from what SQLite returns, please write to hello@footholdindex.com.

## Filter rules

- **contains** ignores the case of A to Z and looks at numbers as they are shown. It does not search inside BLOBs.
- **is**, **>** and the others compare numbers as numbers and text as text, character by character. `5` matches the number 5 and the text `5`.
- NULL is found only with **is NULL**.

Sorting follows SQLite: NULL, numbers, text, BLOBs, with the column's own `NOCASE` or `RTRIM` rule.

## Speed

Measured on 22 December 2026 on one Mac (14 cores, local SSD, file already in the system's cache) with [a script you can run](https://github.com/footholdindex/readonly-sqlite-browser/blob/main/scripts/speed.js). The file is 3.7 GB: one table of 22 million rows and one index.

| Step | Time | Read from the file |
| --- | --- | --- |
| Open and show the first 500 rows | 0.07 s | 147 KB |
| Show the last 500 rows | 0.002 s | 86 KB |
| Go to a row id in the middle | 0.002 s | 135 KB |
| Sort by a column with an index, first 500 | 0.02 s | 4.1 MB |
| Count all rows | 0.3 s | 3.3 GB |
| Search all 22 million texts | 8.4 s | 3.3 GB |
| Sort by a text column without an index | 10.8 s | 3.3 GB |

A slower disk, or a file that was not read recently, makes the last three slower. The time to draw the page comes on top. After opening, we also count the rows of small tables for the list; that reads at most about 24 MB.
