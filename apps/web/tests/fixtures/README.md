# Browser fixtures

Two kinds of Playwright checkers live here. Component fixtures mount production
components in a Vite page with stubbed composables (`npm run fixture:forms:serve`
or the search config, then a `check-*.mjs`). Whole-app fixtures drive the built
static dashboard with every external service answered by the script.

Every checker uses the lockfile-pinned Playwright package. Install its browser
once with `npx playwright install chromium`, or set `HTP_FIXTURE_CHROME` to a
system Chrome or Chromium binary (for example
`HTP_FIXTURE_CHROME=/usr/bin/google-chrome-stable`).

# Whole-app fixtures (static artifact)

Build with `npm run build:static` (plus the flags named below), serve with
`npm run static:serve` (wrangler dev, `http://127.0.0.1:8788`), then run the
checker. They only run against loopback; `HTP_TEST_ORIGIN` (`HTP_SHELL_ORIGIN`
for the shell fixture) selects another loopback origin.

Sign-in is the same in all of them (`identity-session.mjs`): the session is the
oidc-client-ts user stored in `localStorage` under
`oidc.user:https://id.hatchtech.dev:<client id>`, seeded before the app starts.
The scripts answer `https://id.hatchtech.dev` (discovery, authorization and
token endpoints), `https://htp-api.hatchtech.dev` and
`https://htp-data.hatchtech.dev` through request interception and fail on any
other host. Nothing reaches a real service.

| Checker | Build flags | Covers |
| --- | --- | --- |
| `check-shell-static.mjs` | none, or the production flags with `HTP_SHELL_EXPECT_FORMS=1` | Sign-in redirect, the full sign-in round trip through the provider stand-in (PKCE request, callback, validated return path, open-redirect probes), public routes, per-owner persisted context, rolling range, user menu and sign-out, at 1280px and 390px. |
| `check-rollout-held.mjs` | none | Held comparison, Forms and confirmation surfaces make no request and show no controls. With `HTP_ENABLED=1` and a build with `NUXT_PUBLIC_ROLLOUT_FORMS=true NUXT_PUBLIC_ROLLOUT_FORMS_CONFIRMATION=true`: the enabled surfaces. |
| `check-comparison-modes.mjs` (`npm run fixture:comparisons`) | `HTP_COMPARISON_MODE=off` none; `read-only` `NUXT_PUBLIC_ROLLOUT_COMPARISONS_READ_ONLY=true`; `write` `NUXT_PUBLIC_ROLLOUT_COMPARISONS=true`; `both` both flags | Independent audit comparisons through the API's `independent-*` routes in each rollout mode. |
| `check-independent-audits.mjs` (`npm run fixture:comparisons:full`) | `NUXT_PUBLIC_ROLLOUT_COMPARISONS=true` | Replay, import and run reset, unsupported semantics, complete evidence export. |
| `check-verification-dashboard.mjs` | `NUXT_PUBLIC_ROLLOUT_FORMS_VERIFICATION=true` (with or without the Forms flags); `HTP_VERIFICATION_OFF=1` for a build without it | Verification-only switch: a non-owner sees no control, the owner creates and confirms one DNS challenge through the API's owner routes only, every other Forms surface stays held. `check-verification.mjs` covers the component alone (errors, expiry, session changes in flight). |
| `check-saved-coverage.mjs` | none | Saved-run evidence and coverage panel for legacy, partial, truncated and unsupported contracts. |
| `check-s14-saved-display.mjs` | none; `NUXT_PUBLIC_ROLLOUT_REMEDIATION=true` on both the build and the checker adds the remediation picker | Schema-4 receiver semantics, exact-byte downloads and digests in the normal dashboard. |

# Bing dashboard browser fixture

This client-side fixture mounts the production `BingDashboard.vue` and `ReportSyncNotice.vue` with a mocked authenticated workspace and post-RPC data. The chart and unrelated UI components are stubs. No provider or customer session is used. SQL tests separately check the no-match and rebind responses and source isolation.

From `apps/web`, run `npm ci` once. Start the fixture with `npm run fixture:bing:serve`, then in another terminal run `npm run fixture:bing:check`. Both commands use the project-local, lockfile-pinned Playwright package. Set `BING_FIXTURE_PORT=4181` on the server and `BING_FIXTURE_BASE_URL=http://127.0.0.1:4181` on the checker to use another port. The checker waits for each rendered state and asserts exact clicks and impressions, the missing date, status, and property rebinding.

# Forms inbox browser fixture

Run `npm run fixture:forms:serve`, then `npm run fixture:forms:check` in another terminal. It mounts the actual forms component with synthetic data and checks desktop/mobile response rendering, escaping, export availability and host-quota error messages. It does not exercise a hosted backend.

The same server serves all Forms checkers; every checker reads `BING_FIXTURE_BASE_URL` and the server reads `BING_FIXTURE_PORT`, so a busy 4177 can be avoided. `node tests/fixtures/check-forms-pilot.mjs`, `check-forms-static.mjs`, `check-forms-static-owner.mjs`, `check-forms-static-notifications.mjs` and `check-forms-static-responses.mjs` cover the pilot gates and static owner/notification/response paths. `check-forms-page.mjs` mounts the real `/forms` page with synthetic workspace, flag and eligibility states. `check-forms-table.mjs` runs at 1280px and 390px in `America/New_York` and covers local-time cells, the local-day From/To filter, sort, status filter, search, bounded paging, CSV formula handling and sequential bulk status with the unknown-outcome lock. `?rows=150` on `forms.html` selects the deterministic two-page inbox.

# API-only cross-origin browser fixture

After installing web dependencies and Playwright Chromium, run `cargo test --locked -p htp-api --lib form_ingress::tests::browser_cors_against_actual_api -- --ignored --nocapture` from the repository root. This starts the actual API handler and a mocked RPC server on loopback; the Node fixture provides disposable loopback TLS and synthetic browser host mapping. OpenSSL is required. It tests preflight and browser-visible responses, not a deployed API or real PostgREST.

# Static pilot owner workflow fixture

With `npm run fixture:forms:serve` running, run `node tests/fixtures/check-forms-static-owner.mjs`. It mounts the static (`static=1`) pilot path with synthetic data and a stand-in owner API. It proves eligible and denied pilot behaviour, begin and confirm with the issued token, create and update saves, origin and host reads, and the unknown and refused outcome handling. It fails if any data-API table, RPC or platform function runs, or if any request leaves the fixture origin.

# Repository owner parity fixture

Start `npm run fixture:bing:serve`, then run `node tests/fixtures/check-repository-owner.mjs`.
This mounts the production workspace, RepositorySettings, RepositoryHistory, and RepositoryIssues with a synthetic authenticated transport in both static and legacy modes. It checks website selection, save/stop bodies, commit cursors, issue pages and filters, bearer forwarding, and sign-out. No hosted API or provider calls are made.

# Audit events panel fixture

With `npm run fixture:bing:serve` running, run `node tests/fixtures/check-audit-events.mjs`. It mounts the production `AuditEvents.vue` with a mocked `$data.rpc` and synthetic pages, in `America/New_York`. It checks new, reopened and severity-increased events, local time with the zone named, text-only rendering of markup in data, open and recovered episodes, "Older events" paging with the persisted cursor, retry of a failed older page without losing rows, the empty and malformed-page states, and every producer availability code (only `producer_active` reads an empty list as no events; the others show a notice and the queue counts). No hosted backend is used.

# Host verification browser fixture

`node tests/fixtures/check-form-verify-browser.mjs` (Deno on PATH) loads the dashboard's data client (`app/utils/data-client.ts`) in a page and calls the real `form-verify` handler, started on loopback with mocked DNS and storage. It checks the CORS preflight, the bearer-only request (no project API key), the success body, the readable 422 status, and that a foreign origin is refused.
