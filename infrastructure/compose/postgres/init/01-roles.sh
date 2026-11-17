#!/bin/sh
# Creates the role split required by SAD §5.3 / ADR-0003:
#   aicos_owner  - owns schema objects, runs migrations (never used by the API)
#   app_runtime  - API runtime login: no superuser, no BYPASSRLS, owns nothing
# Passwords come from DEV-ONLY defaults in dev.yml.
set -eu
psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -v owner_pw="$AICOS_OWNER_PASSWORD" -v runtime_pw="$AICOS_RUNTIME_PASSWORD" <<'SQL'
CREATE ROLE aicos_owner LOGIN NOSUPERUSER NOBYPASSRLS CREATEDB NOCREATEROLE PASSWORD :'owner_pw';
CREATE ROLE app_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD :'runtime_pw';
CREATE DATABASE aicos OWNER aicos_owner;
CREATE DATABASE aicos_test OWNER aicos_owner;
REVOKE ALL ON DATABASE aicos FROM PUBLIC;
REVOKE ALL ON DATABASE aicos_test FROM PUBLIC;
GRANT CONNECT ON DATABASE aicos, aicos_test TO app_runtime;
SQL
