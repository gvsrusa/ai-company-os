#!/usr/bin/env bash
# Verified restore drill (M1-19, SAD §18.3): back up the development database, restore it into
# a disposable database, and prove the restore is complete and still secure:
#   - identical row counts for every application table
#   - identical migration ledger
#   - RLS still ENABLED + FORCED with the same policies
# The disposable database is always dropped. Prints elapsed seconds for each phase; the restore
# phase is the measured restore time recorded in docs/runbooks/backup-restore.md (NFR-009).
set -euo pipefail
cd "$(dirname "$0")/.."
C="docker compose -f infrastructure/compose/dev.yml"
SRC="${AICOS_DB:-aicos}"
DST="aicos_restore_$(date -u +%Y%m%d%H%M%S)"
DUMP="$(mktemp -t aicos-restore.XXXXXX)"
psql() { $C exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -qtA "$@"; }
cleanup() { psql -d postgres -c "DROP DATABASE IF EXISTS $DST WITH (FORCE)" >/dev/null 2>&1 || true; rm -f "$DUMP"; }
trap cleanup EXIT
# Millisecond wall clock (portable: BSD date has no %N).
ms() { node -e 'process.stdout.write(String(Date.now()))'; }
secs() { node -e "process.stdout.write(((${2} - ${1}) / 1000).toFixed(1))"; }

t0="$(ms)"
scripts/backup.sh "$DUMP" >/dev/null
t1="$(ms)"
psql -d postgres -c "CREATE DATABASE $DST OWNER aicos_owner"
$C exec -T postgres pg_restore -U postgres -d "$DST" --exit-on-error < "$DUMP"
t2="$(ms)"

fingerprint() {
  psql -d "$1" <<'SQL'
SELECT 'rows:' || string_agg(t.table_name || '=' ||
  (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I', t.table_name), false, true, '')))[1]::text,
  ',' ORDER BY t.table_name)
FROM information_schema.tables t WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE';
SELECT 'migrations:' || string_agg(name, ',' ORDER BY name) FROM kysely_migration;
SELECT 'rls:' || string_agg(relname || '=' || relrowsecurity || '/' || relforcerowsecurity, ',' ORDER BY relname)
  FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> 'users' AND relname NOT LIKE 'kysely%';
SELECT 'policies:' || string_agg(tablename || '.' || policyname, ',' ORDER BY tablename, policyname) FROM pg_policies;
SQL
}

src="$(fingerprint "$SRC")"
dst="$(fingerprint "$DST")"
if [ "$src" != "$dst" ]; then
  echo "FAIL: restored database differs from source"; diff <(echo "$src") <(echo "$dst") || true; exit 1
fi
echo "$dst" | grep -q 'false' && { echo "FAIL: RLS not enabled/forced after restore"; exit 1; }
t3="$(ms)"
echo "PASS: restore of '$SRC' into disposable '$DST' verified"
echo "$dst" | head -2
size="$(psql -d "$DST" -c "SELECT pg_size_pretty(pg_database_size(current_database()))")"
echo "dump: $(wc -c < "$DUMP" | tr -d ' ') bytes; restored database: $size"
echo "elapsed: backup $(secs "$t0" "$t1")s, restore $(secs "$t1" "$t2")s, verify $(secs "$t2" "$t3")s, total $(secs "$t0" "$t3")s"
