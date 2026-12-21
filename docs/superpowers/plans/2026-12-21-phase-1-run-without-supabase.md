# Phase 1: Run Without Supabase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** HTP's database, data API, background functions and API run locally on stock images with every existing suite passing and no Supabase image or service present.

**Architecture:** Stock PostgreSQL 17 plus a baseline SQL file that supplies what Supabase's image did. PostgREST verifies tokens from two signers (HTP's own key and an identity provider) and maps the provider's subject to HTP's user id. A Caddy gateway keeps the `/rest/v1` and `/functions/v1` paths.

**Tech Stack:** PostgreSQL 17, PostgREST 16.8 (pinned by digest), Caddy 2.10, Deno 2, podman, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-21-datacenter-move-and-zitadel-design.md`

## Global Constraints

- The 61 files in `supabase/migrations/` are not edited.
- Role names `anon`, `authenticated`, `service_role`, `authenticator` and schema `auth` are kept.
- HTP-signed tokens: issuer `htp`, role in claim `htp_role`. No other issuer may name a role.
- Identity-provider tokens carry no role; the caller is `authenticated` only when `auth.users` has their (issuer, subject).
- Images are pinned by digest in `scripts/platform/stack.sh`.

## Review Focus

- A token signed by the identity provider's key that carries `htp_role`: refused with 403. (Task 1, tested.)
- A verified token for a person with no HTP account: signed out, never an error page that leaks existence. (Task 1, tested.)
- A read (GET) by a first-time user: must not need a write. (Task 1, tested.)
- Rerunning `migrate.sh` after a failed migration: applies only what is missing. (Task 1, test to add in Task 2.)
- A function request with an oversized body or no secret: refused before any database call. (Task 3, existing Deno tests.)

---

### Task 1: Baseline, migration runner and local stack (done)

**Files:** `supabase/platform/baseline.sql`, `scripts/platform/migrate.sh`, `scripts/platform/stack.sh`, `scripts/platform/keys.mjs`, `scripts/platform/Caddyfile`, `scripts/platform/check.test.mjs`

**Interfaces produced:**
- `scripts/platform/stack.sh up|check|test|down`; gateway at `http://127.0.0.1:${HTP_STACK_PORT:-54321}`; keys in `.local/platform/<pod>/`.
- SQL: `auth.uid() uuid`, `auth.jwt() jsonb`, `auth.raw_claims() jsonb`, `auth.pre_request()`, `public.ensure_user(p_issuer text, p_subject text, p_email text) uuid`, table `auth.users(id, issuer, subject, email, created_at)`, ledger `platform.migrations(version)`.

- [x] `scripts/platform/stack.sh test` passes 8 checks.

### Task 2: Move the native harnesses onto the stack

**Files:** Modify `scripts/comparison-native/run.sh`, `scripts/remediation-native/run.sh`, `scripts/bounded-dashboard-native/run.sh`, `scripts/search-bounded-native/run.sh`, `scripts/s14-schema4-e2e/run.sh`, `scripts/s14-wire2-e2e/*`, `supabase/tests/forms-delivery-*-local.py`, `supabase/tests/forms-notification-producer-local.py`.

- [ ] Replace each harness's Supabase image and inline `auth` stubs with `stack.sh up` and tokens from the stack's keys. Fixture users are rows in `auth.users`.
- [ ] Each harness's existing checks pass. Closes #159.

### Task 3: Function service (stack part done)

**Files:** `scripts/platform/stack.sh`, `scripts/platform/Caddyfile`, `scripts/platform/keys.mjs`, `scripts/platform/check.test.mjs`. The functions themselves are unchanged.

Each function starts as its own Deno process (`deno run <name>/index.ts`, address from `DENO_SERVE_ADDRESS`), because each wires its dependencies in its own `import.meta.main` block. The gateway routes `/functions/v1/<name>` to it. They present `service-token.txt` as `SUPABASE_SERVICE_ROLE_KEY`.

- [x] `deno test --no-check --allow-all` in `supabase/functions`: 58 passed.
- [x] Stack check: a scheduled function without its secret is refused; an unknown name answers 404; `bing-sync` with its secret reaches the database and answers 200.
- [x] `migrate.sh` rerun applies nothing.
- [ ] `form-verify` with a person's identity-provider token (it forwards the bearer to PostgREST): add a check with a seeded host challenge.
- [ ] Container image for the cluster (Phase 2 builds it from `supabase/functions`).

### Task 4: API identity verifier

**Files:** Modify `apps/api/src/auth.rs`, `apps/api/src/lib.rs`, `apps/api/tests/auth.rs`.

**Interfaces produced:** `IdentityAuth::new(issuer: &str, jwks_url: &str, audience: &str)`; environment `HTP_IDENTITY_ISSUER`, `HTP_IDENTITY_JWKS_URL`, `HTP_IDENTITY_AUDIENCE`, `HTP_DATA_URL`, `HTP_SERVICE_TOKEN`.

- [ ] Failing tests first: numeric subject accepted; `aud` array containing the audience accepted; wrong issuer, wrong audience, expired, HS256 and unknown `kid` refused; `AuthenticatedUser.id` is the uuid returned by `ensure_user`.
- [ ] Implement; keep the 300 s key cache and 30 s refresh limit.
- [ ] API integration test against the stack: sign in as a new subject, create a website, read it back through `/rest/v1` with the same token.

### Task 5: CI

- [ ] `forms-pr.yml` and `search-evidence.yml` use the pinned stock images; add a job that runs `scripts/platform/stack.sh test`.
