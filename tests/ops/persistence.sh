#!/usr/bin/env bash
# M1-03: data written to PostgreSQL survives a controlled container restart.
set -euo pipefail
C="docker compose -f infrastructure/compose/dev.yml"
marker="persist-$(date +%s)-$RANDOM"
$C exec -T postgres psql -U postgres -d postgres -qtAc "CREATE TABLE IF NOT EXISTS ops_persistence_probe(v text); INSERT INTO ops_persistence_probe VALUES ('$marker');"
$C restart postgres >/dev/null
$C up -d --wait postgres >/dev/null
found=$($C exec -T postgres psql -U postgres -d postgres -qtAc "SELECT count(*) FROM ops_persistence_probe WHERE v = '$marker'")
$C exec -T postgres psql -U postgres -d postgres -qtAc "DROP TABLE ops_persistence_probe" >/dev/null
[ "$found" = "1" ] && echo "PASS: row persisted across restart" || { echo "FAIL: row missing after restart"; exit 1; }
