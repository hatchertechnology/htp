# HTP: datacenter move, ZITADEL sign-in and in-flight cleanup

Date: 2026-12-21. Status: proposed, not yet approved.

## Why

HTP now has paying customers, and its user-facing parts run on a home server
(Thor). Those parts move to the DigitalOcean Kubernetes cluster in ATL1. Sign-in
moves to the shared identity service at `id.hatchtech.dev` (ZITADEL), and HTP
stops depending on Supabase. Work left unfinished in November is closed out so
the move does not carry it along.

## Goals

- Dashboard, API, data API and database run in the DigitalOcean cluster.
- People and agents sign in through `id.hatchtech.dev`.
- No Supabase services remain (Auth, edge functions, vault, gateway, studio).
- Every branch, worktree, draft PR and open issue has a recorded outcome.

## Non-goals

- Moving the SEOsmith scanner. It stays on Thor and posts results to the API.
- Rewriting the SQL functions or replacing PostgREST with direct SQL.
- Renaming the `supabase/` directory, the `auth` schema or the `anon`,
  `authenticated` and `service_role` database roles. They stay so the 61
  migrations and their tests keep working unchanged.
- New product features. Wave 2 and Wave 3 roadmap issues stay as they are.

## Anti-goals

- A customer losing access or data during cutover.
- Two identity systems running side by side after the move.
- A database on the public internet whose only protection is new, untested rules.

## What was tested (2026-12-21)

Run locally with throwaway containers; nothing live was changed.

| Question | Result |
| --- | --- |
| Do the migrations need Supabase's Postgres image? | No. All 61 apply to stock Postgres 17 after a 25-line baseline (roles, `auth` schema, `auth.uid()`, `auth.jwt()`). |
| Can PostgREST verify ZITADEL tokens? | Yes. PostgREST 16.8 loaded the live `id.hatchtech.dev` keys (two RSA keys, RS256). Wrong audience, expired and wrongly signed tokens were refused. An array `aud` is accepted when one entry matches. |
| Can a numeric ZITADEL user id drive `auth.uid()`? | Yes. A lookup table maps issuer and subject to HTP's UUID. A known user saw only their own website; an unknown user and a wrong issuer got the signed-out role. |
| Can the signed-in role be set without a custom claim? | Yes. A pre-request function switched the role for the request. This works on 16.8 but PostgREST does not document it either way. |
| Can keys be replaced without a restart? | Yes. Keys stored in the database and `NOTIFY pgrst, 'reload config'` took effect in two seconds. |
| Can the user be created on first request? | No. PostgREST runs reads in read-only transactions. The API must create the user row at first sign-in. |

Tokens in the test were signed with a local key and shaped like ZITADEL's
documented JWT access token. A real token from an HTP application in ZITADEL has
not been tested yet; that is the first task of Phase 3.

## What the documentation says

| Topic | Finding | Effect on the design |
| --- | --- | --- |
| ZITADEL key rotation | Manual only, through the web keys API. Old keys stay published until deleted. | A simple key copy job is enough. Rotation gets a runbook: add key, wait for copy, activate. |
| ZITADEL access tokens | Opaque by default. JWT is a per-application setting. `aud` holds the project id and client ids. | Each HTP application is set to JWT. HTP checks `iss` and that `aud` contains the HTP project id. |
| Custom claims | Need an external webhook (Actions V2) or the deprecated V1 scripts. | Avoided. The pre-request function sets the role. The webhook is the fallback. |
| ZITADEL user ids | Numeric when generated; a caller may supply its own string at creation. | The lookup table handles both. |
| Agent sign-in (MCP) | Automatic client registration is instance-wide and must allow unauthenticated callers. The `resource` parameter is ignored. Client metadata documents are unsupported. One open bug (zitadel#13160) affects clients that send no scope. | Automatic registration was turned on 2026-12-21 (see Identity). Registered clients land in the auto-created "ZITADEL DCR" project, not the HTP project, so how their tokens carry the HTP audience is tested first in Phase 3. |
| PostgREST | Cannot fetch keys from a URL. Supports RS256, ES256 and EdDSA. Transaction-mode poolers need prepared statements off and break `LISTEN`. | Connect directly with a small pool. |
| DO managed Postgres 17 | Has `pg_cron`, `pgcrypto`. No `pg_net`, no vault. Admin is not a superuser but can create roles and bypass row rules. The 1 GB plan allows 22 connections. | Schedules and outbound calls move out of the database. Role setup must be proven on DO before anything else. |

## Approaches

| | A. Postgres + PostgREST, ZITADEL tokens direct | B. Whole Supabase stack on DO | C. Rewrite the API to plain SQL |
| --- | --- | --- | --- |
| Summary | Keep the database and data API. Replace Auth with ZITADEL. Fold functions and schedules into the API and cluster jobs. | Same stack in a new place, ZITADEL as a login provider. | Remove PostgREST; move SQL-function logic into Rust. |
| SQL and tests | Kept | Kept | Largely rewritten |
| Leaves Supabase | Yes | No | Yes |
| Size | Medium | Small | Very large |

Chosen: **A**, with PostgREST reachable from the browser and trusting ZITADEL
tokens directly. It leaves Supabase without rewriting tested logic, and the
Forms screen keeps its direct data calls. B keeps what we want to leave. C can
still happen later, one module at a time.

## Target design

```text
Browser ──► Cloudflare ──► htp.hatchtech.dev        static dashboard (unchanged host)
                       ├─► htp-api.hatchtech.dev    Rust API        ┐
                       └─► htp-data.hatchtech.dev   PostgREST       ├ DO cluster, namespace htp
Agents (MCP) ─────────────► htp-api.hatchtech.dev/mcp               ┘
                                         │
                                         ▼
                              DO managed Postgres 17 (database htp)

id.hatchtech.dev (ZITADEL) issues every user and agent token.
Thor: SEOsmith scanner ──► htp-api.hatchtech.dev (ingest token, as today)
```

### Identity

- A separate ZITADEL organization, **HTP Customers**, invite-only. Customer
  accounts live there so employee rules such as mandatory MFA can differ.
- One ZITADEL project, **HTP**, with a browser application for the dashboard
  (PKCE, no secret) that issues JWT access tokens.
- Agents register themselves. Automatic client registration
  (`/oauth/v2/register`, unauthenticated callers allowed) was enabled on the
  identity service on 2026-12-21 and verified by registering and deleting one
  test client. The API must not trust a token only because ZITADEL signed it:
  it checks the HTP audience and that the user has an HTP account.
- `auth.users` becomes HTP's own table: `id uuid`, `issuer`, `subject`, `email`,
  unique on issuer and subject. Existing foreign keys keep pointing at it.
- `auth.uid()` returns the mapped UUID. `auth.jwt()` returns the claims with the
  mapped `sub` and `is_anonymous: false`, so the 114 existing checks pass.
- The API verifies ZITADEL tokens itself (`apps/api/src/auth.rs`): RS256, issuer,
  audience contains the HTP project id, not expired. On first sign-in it creates
  the `auth.users` row.
- PostgREST verifies the same tokens. Its pre-request function sets the
  `authenticated` role only when the issuer matches and the user row exists.
- The API's own calls use a token signed with an HTP key whose public half is
  in PostgREST's key set, with issuer `htp` and the role in `htp_role`.
  PostgREST would accept `htp_role` from any key it trusts, including the
  identity provider's, so the pre-request function refuses a role claim from
  any issuer other than `htp`.
- `public.ensure_user(issuer, subject, email)` creates the account at first
  sign-in. Only the service role may call it.
- A cluster job copies ZITADEL's published keys into PostgREST every five
  minutes and triggers a reload. It never removes the HTP key.

### Dashboard

- `supabase-js` is removed. Sign-in uses a standard OIDC client library
  (`oidc-client-ts`); data calls use `@supabase/postgrest-js`, which is the same
  query builder the code already calls.
- `/sign-in` redirects to ZITADEL. The password form, the sign-up mode and
  `/oauth/consent` are deleted; ZITADEL shows consent.
- The Authorized Agents screen loses list-and-revoke for now and links to the
  ZITADEL account page. Restoring it is a follow-up issue.

### Replacing Supabase services

| Today | After |
| --- | --- |
| Auth (GoTrue) | ZITADEL |
| Edge functions `google-sync`, `bing-sync`, `form-notifications`, `form-verify`, `form-confirm-recipient` (about 4,200 lines with tests) | The same Deno code in a plain Deno container, reached at `/functions/v1/*` through the gateway |
| `pg_cron` + `pg_net` schedules (four) | Kubernetes CronJobs that call internal API routes |
| Vault secrets | Kubernetes secrets, SOPS-encrypted like the rest |
| Gateway (Kong) | A small Caddy gateway that serves PostgREST at `/rest/v1` and the function service at `/functions/v1`, so no caller's URLs change |
| Studio, Meta | Not replaced |

### Hosting

- Namespace `htp` in the ATL1 cluster: `htp-api`, `postgrest`, the key copy job,
  the schedules, and `cloudflared` with its own tunnel. Keeping Cloudflare in
  front preserves the Forms ingress trust check and keeps the origin private.
- Images go to the DigitalOcean registry `hatchk8s`. Harbor is reachable only on
  the tailnet, so the DO cluster cannot pull from it.
- Manifests and encrypted secrets live beside the shared ingress files in the
  private `digitalocean` directory, as `htp/`, following the Thor layout
  (`k8s.yaml`, `deploy.sh`, `check.sh`, `secrets.sops.yaml`).
- Database: a second database, `htp`, on the existing managed Postgres 17
  cluster that ZITADEL uses, connected directly. That cluster has 1 GB and 22
  connections, so PostgREST and the API get small fixed pools, and Phase 2
  measures headroom before cutover and resizes the cluster if needed.

## Decisions made by the owner (2026-12-21)

1. **Database:** a second database on the existing managed cluster.
2. **Accounts:** invite-only, in a separate "HTP Customers" organization.
3. **Agents:** automatic client registration, enabled on the identity service.

4. **Old branches:** each unmerged local-only branch gets an `archive/<name>`
   tag pushed to GitHub before the branch is deleted. The repository is public,
   so these become public.

## Calls I made

- Keep the `auth` schema and role names instead of renaming to HTP names.
- Pre-request role switch instead of a ZITADEL webhook, guarded by a test that
  runs against the pinned PostgREST image.
- Cloudflare tunnel instead of the shared Gateway, because the Gateway is
  TLS passthrough and would need a per-app TLS proxy and a new Forms trust mode.
- `htp-data.hatchtech.dev` as the PostgREST hostname.
- Scheduled provider sync runs in the DO cluster, not on Thor: it is light and
  it holds customer credentials.

## Phases

Each phase ends with a check that must pass before the next starts.

### Phase 0: clear the decks

- **Worktrees (160, about 14 GB).** For each one with changes, save the diff and
  untracked files to an archive folder outside the repository. Then remove
  every worktree and prune. Thirty-three have edits to tracked files, almost
  all integration scratch from 2026-11-23 at commits already merged.
- **Branches.**

  | Group | Branches | Outcome |
  | --- | --- | --- |
  | Already in main | `forms-notif-queue-maintenance`, `forms-notif-producer-fence`, `forms-static-owner-workflow`, `forms-baseline-contract-fix`, `forms90-fly-baseline`, `forms-authenticated-ingress`, `pr/58-merge` | Delete |
  | Merged PR, stray commits | `forms-mcp-field-schema` (#124), `fix/32-canonical-history` (#35), `codex/issue-14-page-performance` (#30) | Read the stray commits, then delete |
  | S14, pre-schema-4 | `s14-native-receipts` (21), `s14-receipt-e2e` (17), `s14-semantic-reconstruction` (16), `s14-auth-harness` (7), `s14-conformance-reconcile` (2), `s14-receiver-resource` (1), `s14-worker-api-experiment` (1) | Confirm PRs #141–#158 superseded them, archive-tag, delete |
  | Prototypes | `search-bounded-prototype`, `search-source-materialization`, `comparison-native-read`, `test/32-reconnect-gap-recovery` | Archive-tag, link from #23 and #11, delete |
  | Live | `forms-domain-verification-ui` (#89) and `-deploy`; `htp-surfaces` (#60) and `htp-policy` | Keep; see Phase 5 |
  | Merged remote branches | About 40 `s14/*`, `w1c/*`, `wave1/*` | Delete on the remote |

- **Issues.** Fix #136 (Disconnect Google spinner) and #161 (Save shown for
  non-comparable reports). Do #138 (remove the legacy web bridge) so dead code
  is not carried across. Fold #159 into Phase 1. Leave #2 waiting on Google.
  Open one tracking issue per phase under a new "Platform move" milestone.
- **Docs.** Correct the README's deploy section when Phase 4 ends. The wiki is
  enabled but empty; leave it.

Check: `git worktree list` shows one entry; every remaining branch has an open
PR or an issue that names it.

### Phase 1: run without Supabase, locally

- Add the baseline migration (roles, `auth` schema, mapping table, functions,
  pre-request function) so it sorts before the first existing migration.
- One command starts stock Postgres 17, PostgREST and the API, applies all
  migrations and runs the checks. This replaces the Supabase-image harnesses
  and closes #159.
- Run the five edge functions as a Deno service behind the gateway. The
  schedules in `supabase/cron` become cluster jobs in Phase 2; nothing in the
  migrations uses `pg_net`, `pg_cron` or the vault.
- Switch CI (`forms-pr.yml`, `search-evidence.yml`) to the stock images.

Check: the existing SQL, API and fixture suites pass against the stock stack
with no Supabase image present.

### Phase 2: stand up on DigitalOcean (no traffic)

- Prove role creation on DO first: `authenticator`, `service_role` with bypass,
  membership grants. If DO refuses, stop and revisit.
- Create the database, namespace, tunnel, secrets, PostgREST, API, key copy job
  and the four schedules. Push images to `hatchk8s`.
- Temporary hostnames for checking.

Check: `check.sh` passes in-cluster and through the tunnel; schedules run once
against an empty database; the scanner on Thor can post to the temporary API
host.

### Phase 3: ZITADEL sign-in

- Create the HTP project and both applications. Capture a real access token and
  rerun the spike checks with it.
- API: new verifier and first-sign-in user creation.
- Dashboard: OIDC sign-in, PostgREST client, remove password and consent pages.
  Rework the fixture checks that use synthetic Supabase sessions.
- Create the HTP Customers organization and grant it the HTP project.
- Agents: first prove that a self-registered client's token can carry the HTP
  audience (advertised scopes in the MCP resource metadata). Then point the
  metadata at ZITADEL. Test with Claude Code and Codex, including a client
  that sends no scope.
- Send one real invitation email. Delivery through Postmark has not been proven.

Check: an invited person signs in, sees only their websites through both the
API and the data API, and an agent connects and lists the same websites.

### Phase 4: cut over

- Announce a short maintenance window. Stop writes on Thor.
- Copy data (13 MB, two accounts): `public` data, plus `auth.users` ids so
  ownership survives. Link each account to its ZITADEL identity by email.
- Carry over the provider grant encryption key, Forms keys and ingest tokens.
- Move `htp-api.hatchtech.dev` to the DO tunnel. Deploy the dashboard build that
  uses ZITADEL. Repoint the scanner's `HTP_INGEST_URL`, which still targets the
  Fly host.
- Keep Thor's stack stopped but intact for 14 days as the rollback.

Check: both existing accounts work; a scan completes end to end; Forms intake
accepts a test submission; scheduled sync runs.

### Phase 5: retire and resume

- Delete the Fly app, Thor's `htp-api` and `supabase` namespaces (after a final
  backup) and the `supabase.hatchtech.dev` route. Remove `fly.toml`,
  `deploy-functions-thor.sh` and `supabase/functions`.
- Rebase #89 on the new sign-in and finish it. Rebase #60 and `htp-policy` on
  the new schedule mechanism and decide whether they proceed in Wave 2.
- Update the roadmap issue #5 and #18/#28 with what the move delivered.

## Corrections after Phase 1 began (2026-12-21)

- The edge functions are about 4,200 lines, not 500; the first count covered
  only their entry files. Porting them to Rust is dropped. They are ordinary
  Deno HTTP handlers and run unchanged in a Deno container.
- `/rest/v1` and `/functions/v1` appear in about 70 call sites and their test
  fixtures. A gateway keeps those paths, so the API, workers and dashboard need
  no URL changes.
- Most database tests already run on PGlite or stock Postgres. Only the
  `scripts/*-native` harnesses and three Forms scripts use the Supabase image.
- State of the current database on Thor: one website, two accounts, two form
  responses, no provider connections, no delivered scans. The scanner last ran
  on 2026-11-27. Nothing scheduled has been missed, because nothing is
  connected; the missing schedules and the scanner's old ingest address still
  need fixing before a customer connects a provider or a scan is requested.

## Proven on the managed database (2026-12-21)

- The admin role (`doadmin`) is not a superuser but could create the request
  roles, including `service_role` with bypass, and grant them to
  `authenticator`.
- Four migrations verify that functions are owned and granted by the role
  named `postgres`. The managed service reserves that name. The migration
  runner takes `HTP_DB_OWNER=doadmin` and substitutes the pinned owner name as
  each file is sent; the files are unchanged. With that, all 61 migrations
  applied to an empty database `htp` on the shared cluster. That database now
  exists with the schema and no data.
- The cluster allows 25 connections; 14 were in use before HTP connects.
  PostgREST and the API must stay within a handful, or the cluster is resized.

## What was built (2026-12-21)

The phases ran in order on one day. Where the result differs from the design
above, this section is correct.

**Platform.** `supabase/platform/baseline.sql` plus the unchanged migrations
on stock PostgreSQL 17; PostgREST; a Caddy gateway that keeps `/rest/v1` and
`/functions/v1/<name>`; the five functions as plain Deno processes; a
scheduler container. `scripts/platform/stack.sh test` runs all of it locally
and in CI (`.github/workflows/platform.yml`).

**Keys.** The managed admin role may not store PostgREST settings on a role,
so PostgREST reads its keys through a `db-pre-config` function from two
tables: HTP's own signing keys and the provider's, which the scheduler copies
every ten minutes. There is no separate key copy job.

**Access is by granted role, not audience.** The provider adds HTP's audience
to a token for any client that asks. The API and the database both require the
HTP project role. Removing the role ends access (measured: API 403, data API
401).

**Agents get opaque tokens.** Automatically registered clients do not receive
signed tokens. The API introspects them at the provider and continues with a
five-minute token signed by HTP's own key. The database accepts a token that
claims HTP as issuer only when it is signed with one of HTP's keys; a check
found the provider's key was accepted for such a token, and the baseline now
refuses it.

**Hosting.** Images are public on GitHub's container registry (the
DigitalOcean registry plan was full). One Cloudflare tunnel carries the API
and data API hostnames; a load balancer is the unused fallback. Schedules:
the scheduler container for the three functions, `pg_cron` from the
maintenance database for the audit runner. No `pg_net`, no vault.

**Cutover.** Data copied with ids kept. The owner's account is linked to
their provider identity; the second account owns nothing and is stored
unlinked. `htp-api.hatchtech.dev` points at the new tunnel and the dashboard
is deployed with the new sign-in. The old stack is untouched as the fallback
until 2027-01-04.

**Not proven by a person yet.** A full interactive sign-in on the dashboard,
an agent connecting through dynamic registration, and delivery of an
invitation email. The provider serves OpenID discovery only, not
`/.well-known/oauth-authorization-server`.

The scanner's address change (seosmith#69) is merged and live on Thor: it
posts to `htp-api.hatchtech.dev`, so nothing uses the Fly host any more. The
API server refuses to start without the identity settings; the earlier
sign-in mode remains only as a verifier that the API's own test fixtures
construct.

**Left open.** Deleting the Fly app and the old stack after the fallback
period. Converting the API's test fixtures off the earlier verifier so it can
be deleted. Form notification delivery is not configured, as before the
move.

## Risks

| Risk | Mitigation |
| --- | --- |
| The pre-request role switch stops working in a later PostgREST | Image pinned by digest; a test fails the build; webhook claim is the fallback |
| Key copy job fails after a rotation | Rotation is manual and follows the runbook; the job alerts on failure |
| DO role limits block the PostgREST role pattern | Proven first in Phase 2, before anything depends on it |
| A self-registered agent's token lacks the HTP audience, or the no-scope bug blocks a client | Tested first in Phase 3; a pre-registered client id is the fallback, which Claude Code, claude.ai and Codex all accept |
| Anyone on the internet can register a client on the identity service | Registration alone grants nothing: a person must still sign in and hold an HTP account. Review the ZITADEL DCR project for junk clients periodically |
| The shared 1 GB database runs out of connections or memory | Fixed small pools; headroom measured in Phase 2; resize before cutover if needed |
| Invitation or recovery email does not arrive | Tested in Phase 3 before any customer is invited |
| Scheduled sync and scan ingest are not wired on the current host | Checked: no provider is connected and no scan has run since the move to Thor, so no data was missed. Both are wired correctly in Phase 2 |

## Left to the builder

- Library choice details inside the dashboard, file layout of the new API
  modules, and CronJob schedules, following the existing code's patterns.
- The exact order of branch deletions inside Phase 0.
