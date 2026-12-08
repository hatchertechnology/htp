#!/usr/bin/env bash
# Deploys HTP's Edge Functions to the self-hosted Supabase on Thor.
# Self-hosted edge-runtime serves functions from a directory; `supabase
# functions deploy` only targets hosted projects. The runtime's router (main/)
# and import map (deno.jsonc) come from the thor repo (supabase/deploy.sh) and
# are protected from deletion here. Function secrets are Kubernetes Secrets
# (htp-functions, htp-functions-external) managed in the thor repo.
set -euo pipefail
cd "$(dirname "$0")/../supabase/functions"
rsync -a --delete \
  --filter='P main/' --filter='P deno.jsonc' \
  --exclude='*_test.ts' --exclude='browser_fixture.ts' --exclude='.env*' \
  ./ thor:/hatch1/services/supabase/state/functions/
kubectl --context thor -n supabase rollout restart deployment/functions
kubectl --context thor -n supabase rollout status deployment/functions --timeout=5m
