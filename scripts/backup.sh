#!/usr/bin/env bash
# Logical backup of the local development database (SAD §18.3).
# Runs pg_dump as the cluster superuser inside the Postgres container: FORCE RLS would hide
# rows from the owner role, and a backup must never be silently partial.
# Usage: scripts/backup.sh [output-file]   (default: backups/aicos-<UTC timestamp>.dump)
set -euo pipefail
cd "$(dirname "$0")/.."
DB="${AICOS_DB:-aicos}"
OUT="${1:-backups/aicos-$(date -u +%Y%m%dT%H%M%SZ).dump}"
mkdir -p "$(dirname "$OUT")"
docker compose -f infrastructure/compose/dev.yml exec -T postgres \
  pg_dump -U postgres -d "$DB" --format=custom --no-password > "$OUT"
[ -s "$OUT" ] || { echo "backup failed: empty file" >&2; exit 1; }
echo "backup written: $OUT ($(wc -c < "$OUT" | tr -d ' ') bytes)"
