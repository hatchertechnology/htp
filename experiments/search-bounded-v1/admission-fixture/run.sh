#!/usr/bin/env bash
set -euo pipefail
fixture_name="search-admission-fixture-$$"
fixture_image='public.ecr.aws/supabase/postgres:17.11.0.003'
fixture_dir=$(cd "$(dirname "$0")" && pwd)
podman image exists "$fixture_image" || { echo 'Local image absent; no pull attempted' >&2; exit 1; }
cleanup() { podman rm -f "$fixture_name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
podman run -d --rm --network none --name "$fixture_name" --memory 1g --shm-size 256m -e POSTGRES_PASSWORD=synthetic "$fixture_image" >/dev/null
ready=false
for i in $(seq 1 60); do
  if podman exec -e PGPASSWORD=synthetic "$fixture_name" psql -U supabase_admin -h 127.0.0.1 -d postgres -qAtc 'select 1' >/dev/null 2>&1; then ready=true; break; fi
  sleep 1
done
[ "$ready" = true ] || { echo 'Disposable PG did not become ready' >&2; exit 1; }
podman exec -i -e PGPASSWORD=synthetic "$fixture_name" psql -v ON_ERROR_STOP=1 -U supabase_admin -h 127.0.0.1 -d postgres < "$fixture_dir/setup.sql"
if [ -f "$fixture_dir/check.py" ]; then PYTHONDONTWRITEBYTECODE=1 python3 "$fixture_dir/check.py" "$fixture_name"; fi
