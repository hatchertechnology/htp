#!/usr/bin/env bash
# Apply the platform baseline and every pending migration, in order.
#
#   scripts/platform/migrate.sh [psql connection arguments...]
#
# Connection arguments are passed to psql unchanged (or use PG* variables).
# Set PSQL to wrap psql, e.g. PSQL="podman exec -i mydb psql -U postgres".
# Each migration is recorded in platform.migrations after it succeeds, so a
# failed run can be repeated. Migrations manage their own transactions.
#
# HTP_DB_OWNER: the role that owns the objects, when it is not `postgres`.
# Several migrations verify that functions are owned and granted by the role
# literally named postgres. A managed service reserves that name for itself
# and gives an admin role instead (DigitalOcean: doadmin). When this is set,
# the pinned owner name is replaced as each migration is sent; the files on
# disk are not changed, and nothing else in them is rewritten.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
read -r -a psql_cmd <<<"${PSQL:-psql}"
run() { "${psql_cmd[@]}" "$@" -X -q -v ON_ERROR_STOP=1; }

owner="${HTP_DB_OWNER:-postgres}"
[[ "$owner" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "HTP_DB_OWNER is not a plain role name" >&2; exit 2; }
send() {
  if [[ "$owner" == postgres ]]; then cat "$1"; else
    sed -E "s/'postgres'::regrole/'$owner'::regrole/g; s/(owner to|OWNER TO) postgres/\\1 $owner/g" "$1"
  fi
}

run "$@" <"$root/supabase/platform/baseline.sql"
applied="$(run "$@" -At -c 'select version from platform.migrations')"
count=0
for file in "$root"/supabase/migrations/*.sql; do
  version="$(basename "$file" .sql)"
  if grep -qxF "$version" <<<"$applied"; then continue; fi
  if ! send "$file" | run "$@" >/dev/null; then echo "migration failed: $version" >&2; exit 1; fi
  run "$@" -c "insert into platform.migrations(version) values ('${version//\'/}')"
  count=$((count + 1))
done
echo "migrations applied: $count"
