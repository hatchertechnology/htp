#!/usr/bin/env bash
# All SQL is executed inside the dedicated stack's database container (run.sh starts it
# with HTP_STACK=htp-w1c8e scripts/platform/stack.sh), never via PGHOST/PGSERVICE.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${OWNER_ID:?}" "${REAL_TOKEN_SHA256:?}" "${FIXTURE_TOKEN_SHA256:?}"
[[ "$OWNER_ID" =~ ^[0-9a-fA-F-]{36}$ && "$REAL_TOKEN_SHA256" =~ ^[0-9a-f]{64}$ && "$FIXTURE_TOKEN_SHA256" =~ ^[0-9a-f]{64}$ ]] || { echo 'invalid seed values' >&2; exit 2; }
[[ $(podman --remote=false inspect --format '{{.State.Running}}' htp-w1c8e-db) == true ]] || { echo 'dedicated database is not running' >&2; exit 2; }
podman --remote=false exec -i htp-w1c8e-db psql -h /var/run/postgresql -p 5432 -U postgres -d postgres -X -v ON_ERROR_STOP=1 -v w1c8e_local_only=1 -v owner_id="$OWNER_ID" -v real_token_sha256="$REAL_TOKEN_SHA256" -v fixture_token_sha256="$FIXTURE_TOKEN_SHA256" < "$here/seed.sql"
