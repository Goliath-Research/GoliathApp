#!/usr/bin/env bash
# Assert the CI service is the intended PostgreSQL major and report whether
# pg_jsonschema is installable. pg_jsonschema is not in the stock postgres image;
# meta_model_phase_c.sql is expected to fall back to the always-on SQL key check.
set -euo pipefail

expected="${EXPECTED_PG_MAJOR:?EXPECTED_PG_MAJOR is required}"
expected_major="${expected%%.*}"
expected_minor=""
if [[ "${expected}" == *.* ]]; then
  expected_minor="${expected#*.}"
  expected_minor="${expected_minor%%.*}"
fi

num="$(psql -v ON_ERROR_STOP=1 -X -At -c "SHOW server_version_num")"
actual_major="$((num / 10000))"
actual_minor="$((num % 10000))"
echo "server_version: $(psql -X -At -c "SHOW server_version")"
echo "psql: $(psql --version)"
echo "pg_jsonschema_available: $(psql -X -At -c "SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_jsonschema')")"

if [[ "${actual_major}" != "${expected_major}" ]]; then
  echo "Expected PostgreSQL ${expected_major}, got ${actual_major}" >&2
  exit 1
fi
if [[ -n "${expected_minor}" && "${actual_minor}" -lt "${expected_minor}" ]]; then
  echo "Expected PostgreSQL >= ${expected_major}.${expected_minor}, got ${actual_major}.${actual_minor}" >&2
  exit 1
fi
