#!/usr/bin/env bash
set -euo pipefail
fixture_name="search-contract-fixture-$$"
fixture_image='public.ecr.aws/supabase/postgres:17.11.0.003'
fixture_dir=$(cd "$(dirname "$0")" && pwd)
podman image exists "$fixture_image" || { echo 'Required local image absent; no pull attempted' >&2; exit 1; }
cleanup() { podman rm -f "$fixture_name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
podman run -d --rm --network none --name "$fixture_name" --memory 1g --shm-size 256m -e POSTGRES_PASSWORD=synthetic "$fixture_image" >/dev/null
for i in $(seq 1 60); do
  if podman exec "$fixture_name" pg_isready -U supabase_admin -d postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
podman exec -i -e PGPASSWORD=synthetic "$fixture_name" psql -v ON_ERROR_STOP=1 -U supabase_admin -h 127.0.0.1 -d postgres < "$fixture_dir/test.sql"

podman exec -i -e PGPASSWORD=synthetic "$fixture_name" psql -v ON_ERROR_STOP=1 -U supabase_admin -h 127.0.0.1 -d postgres < "$fixture_dir/single-input.sql"
python3 "$fixture_dir/overlap_test.py" "$fixture_name"
