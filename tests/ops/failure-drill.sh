#!/usr/bin/env bash
# M6 failure injection: PostgreSQL restarts under a running API (production build). The API must
# report not-ready while the database is gone, fail requests cleanly (problem+json, no crash),
# and recover on its own once the database is back — no API restart.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; [ -f .env ] && . ./.env; set +a
C="docker compose -f infrastructure/compose/dev.yml"
PORT=4100 MGMT=4101
API_PORT=$PORT MGMT_PORT=$MGMT LOG_LEVEL=silent "${AICOS_API_BIN:-apps/api/dist/aicos-api}" &
API=$!
trap 'kill $API 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$MGMT/health/ready" >/dev/null 2>&1 && break; sleep 0.2; done
TOKEN=$(curl -fsS -d grant_type=password -d client_id=aicos-test -d username=alice@alpha.test -d 'password=dev-only-Password1!' -d scope=openid \
  "${OIDC_ISSUER:-http://localhost:8080/realms/aicos}/protocol/openid-connect/token" | node -e 'process.stdin.on("data",d=>process.stdout.write(JSON.parse(d).access_token))')
me() { curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/me"; }
ready() { curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$MGMT/health/ready"; }

[ "$(me)" = 200 ] || { echo "FAIL: API not serving before the drill"; exit 1; }
$C stop postgres >/dev/null
down_ready=$(ready); down_me=$(me)
kill -0 $API || { echo "FAIL: API process died while the database was down"; exit 1; }
$C start postgres >/dev/null; $C up -d --wait postgres >/dev/null
for _ in $(seq 1 50); do [ "$(ready)" = 200 ] && break; sleep 0.2; done
up_me=$(me)
echo "database down: ready=$down_ready /v1/me=$down_me; database back: ready=$(ready) /v1/me=$up_me"
[ "$down_ready" = 503 ] && [ "$down_me" = 503 ] && [ "$up_me" = 200 ] \
  && echo "PASS: API degraded cleanly and recovered without a restart" \
  || { echo "FAIL: unexpected status during failure drill"; exit 1; }
