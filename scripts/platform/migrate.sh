#!/usr/bin/env bash
# Apply the platform baseline and every pending migration, in order.
#
#   scripts/platform/migrate.sh [psql connection arguments...]
#
# Connection arguments are passed to psql unchanged (or use PG* variables).
# Set PSQL to wrap psql, e.g. PSQL="podman exec -i mydb psql -U postgres".
# Each migration is recorded in platform.migrations after it succeeds, so a
# failed run can be repeated. Migrations manage their own transactions.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
read -r -a psql_cmd <<<"${PSQL:-psql}"
run() { "${psql_cmd[@]}" "$@" -X -q -v ON_ERROR_STOP=1; }

run "$@" <"$root/supabase/platform/baseline.sql"
applied="$(run "$@" -At -c 'select version from platform.migrations')"
count=0
for file in "$root"/supabase/migrations/*.sql; do
  version="$(basename "$file" .sql)"
  if grep -qxF "$version" <<<"$applied"; then continue; fi
  if ! run "$@" <"$file" >/dev/null; then echo "migration failed: $version" >&2; exit 1; fi
  run "$@" -c "insert into platform.migrations(version) values ('${version//\'/}')"
  count=$((count + 1))
done
echo "migrations applied: $count"
