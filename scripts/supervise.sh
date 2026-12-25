#!/usr/bin/env bash
# Restarts ZARU whenever the process exits, so a crash does not leave the bot offline.
set -u
cd "$(dirname "$0")/.."
if [ -f .env ]; then
  # Node's own .env parser reads the file, not bash `source`: that split unquoted values with spaces, ran `$(...)`
  # in values, and kept the \r of every line saved on Windows (a key ending in \r is refused by the API).
  # Values come back NUL-separated so spaces, quotes and # survive; like before, .env wins over the environment.
  while IFS= read -r -d '' pair; do
    export "$pair" 2>/dev/null || echo "supervise.sh: skipped a .env line that isn't NAME=value (${pair%%=*})"
  done < <(node -e '
    const { parseEnv } = require("node:util");
    const vars = parseEnv(require("node:fs").readFileSync(".env", "utf8"));
    for (const [name, value] of Object.entries(vars)) {
      process.stdout.write(`${name.trim()}=${String(value).replace(/\r/g, "")}\0`);
    }
  ')
fi
export KNOX_ALLOW_NO_AI="${KNOX_ALLOW_NO_AI:-1}"
while true; do
  if [ "${ZARU_DEV:-}" = "1" ] || [ ! -f apps/bot/dist/index.js ]; then
    pnpm --filter @knox/bot exec tsx src/index.ts || true
  else
    node --dns-result-order=ipv4first --no-network-family-autoselection apps/bot/dist/index.js || true
  fi
  echo "ZARU stopped. Starting again in 5 seconds."
  sleep 5
done
