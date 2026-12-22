#!/bin/sh
# Random comparison with SQLite, several at once.  test/random.sh <databases per worker> [workers] [first seed]
HERE="$(cd "$(dirname "$0")" && pwd)"
N="${1:-100}"; W="${2:-6}"; FIRST="${3:-1}"
TMP="$(mktemp -d)"; trap 'rm -rf "${TMP:?}"' EXIT
i=0
while [ $i -lt "$W" ]; do
  ( done=0
    while [ $done -lt "$N" ]; do
      n=$((N - done)); [ $n -gt 50 ] && n=50
      d="$TMP/$i-$done"; mkdir -p "$d"
      python3 "$HERE/make_random.py" "$d" $((FIRST + i * 100000 + done)) $n || echo '{"failed":1,"maker":1}'
      node "$HERE/compare.js" "$d"
      rm -rf "${TMP:?}/$i-$done"; done=$((done + n))
    done ) > "$TMP/$i.log" 2>&1 &
  i=$((i + 1))
done
wait
cat "$TMP"/*.log | grep -v '^{' | head -c 6000
cat "$TMP"/*.log | node -e '
  const sum = {};
  for (const l of require("fs").readFileSync(0, "utf8").split("\n")) if (l.startsWith("{")) for (const [k, v] of Object.entries(JSON.parse(l))) sum[k] = (sum[k] || 0) + v;
  console.log(JSON.stringify(sum)); process.exit(sum.failed ? 1 : 0);'
