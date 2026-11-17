#!/usr/bin/env bash
# Verified restore drill (M1-19, SAD §18.3): back up the development database, restore it into
# a disposable database, and prove the restore is complete and still secure:
#   - identical row counts for every application table
#   - identical migration ledger
#   - RLS still ENABLED + FORCED with the same policies
# The disposable database is always dropped.
set -euo pipefail
cd "$(dirname "$0")/.."
C="docker compose -f infrastructure/compose/dev.yml"
SRC="${AICOS_DB:-aicos}"
DST="aicos_restore_$(date -u +%Y%m%d%H%M%S)"
DUMP="$(mktemp -t aicos-restore.XXXXXX)"
psql() { $C exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -qtA "$@"; }
cleanup() { psql -d postgres -c "DROP DATABASE IF EXISTS $DST WITH (FORCE)" >/dev/null 2>&1 || true; rm -f "$DUMP"; }
trap cleanup EXIT

scripts/backup.sh "$DUMP" >/dev/null
psql -d postgres -c "CREATE DATABASE $DST OWNER aicos_owner"
$C exec -T postgres pg_restore -U postgres -d "$DST" --exit-on-error < "$DUMP"

fingerprint() {
  psql -d "$1" <<'SQL'
SELECT 'rows:' || string_agg(t || '=' || n, ',' ORDER BY t) FROM (
  SELECT 'tenants' t, count(*) n FROM tenants UNION ALL SELECT 'users', count(*) FROM users
  UNION ALL SELECT 'memberships', count(*) FROM memberships UNION ALL SELECT 'companies', count(*) FROM companies
  UNION ALL SELECT 'projects', count(*) FROM projects UNION ALL SELECT 'audit_events', count(*) FROM audit_events
  UNION ALL SELECT 'outbox_events', count(*) FROM outbox_events UNION ALL SELECT 'idempotency_keys', count(*) FROM idempotency_keys) x;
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
echo "PASS: restore of '$SRC' into disposable '$DST' verified"
echo "$dst" | head -2
