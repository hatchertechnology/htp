#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
pg="h05-read-pg-$$"; rest="h05-read-rest-$$"; pg_created=false; rest_created=false
cleanup() { rc=$?; trap - EXIT; if $rest_created; then podman rm -f "$rest" >/dev/null || rc=1; fi; if $pg_created; then podman rm -f "$pg" >/dev/null || rc=1; fi; if podman container exists "$pg" || podman container exists "$rest"; then rc=1; else echo 'cleanup verified'; fi; exit "$rc"; }
trap cleanup EXIT
podman run --pull=never -d --name "$pg" -e POSTGRES_PASSWORD=fixture-only -p 127.0.0.1::3000 public.ecr.aws/supabase/postgres:17.11.0.004 postgres -D /var/lib/postgresql/data >/dev/null
pg_created=true
ready=false
for i in {1..60}; do if podman logs "$pg" 2>&1 | grep -q 'PostgreSQL init process complete' && podman exec "$pg" pg_isready -U postgres >/dev/null 2>&1; then ready=true; break; fi; sleep 1; done
$ready
podman exec -i "$pg" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q < fixture.sql
podman exec -i "$pg" psql -U supabase_admin -d postgres -v ON_ERROR_STOP=1 -q < read_fixture.sql
podman run --pull=never -d --name "$rest" --network "container:$pg" -e PGRST_DB_URI=postgres://authenticator:fixture-only@127.0.0.1:5432/postgres -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=fixture-only-secret-at-least-thirty-two-bytes public.ecr.aws/supabase/postgrest:v14.18 >/dev/null
rest_created=true
port=$(podman port "$pg" 3000/tcp | sed -n 's/^127\.0\.0\.1:\([0-9]*\)$/\1/p'); [[ "$port" =~ ^[0-9]+$ ]]
ready=false; for i in {1..30}; do if curl -fsS "http://127.0.0.1:$port/" >/dev/null 2>&1; then ready=true; break; fi; sleep 1; done; $ready
python3 read_test.py "$pg" "$port"
