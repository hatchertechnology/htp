# Static dashboard deployment

The dashboard is a static, client-rendered Nuxt app. Cloudflare serves the
generated assets for `htp.hatchtech.dev`; there is no web server behind it and
no other way to deploy it. From the browser it talks to three services:

| Service | Origin | Used for |
| --- | --- | --- |
| HTP API (Rust, on a Kubernetes cluster) | `https://htp-api.hatchtech.dev` | Every HTP operation. Provider authorization (Google, Bing) starts and returns here. |
| Identity provider (OpenID Connect) | `https://id.hatchtech.dev` | Sign-in. |
| Data API (PostgREST and platform functions) | `https://htp-data.hatchtech.dev` | PostgREST reads such as saved audit alerts, and platform functions. |

All three are public values compiled into the bundle (`nuxt.config.ts`,
`.env.example`). The build holds no secret and needs none.

## Build, check and deploy

From `apps/web`, with the production feature flags:

```sh
NUXT_PUBLIC_PAGE_PERFORMANCE_SAMPLES=true \
NUXT_PUBLIC_ROLLOUT_FORMS=true \
NUXT_PUBLIC_ROLLOUT_FORMS_PILOT=true \
NUXT_PUBLIC_ROLLOUT_FORMS_RESPONSES=true \
NUXT_PUBLIC_ROLLOUT_PROVIDER_CONNECT=true \
npm run build:static
npm run static:smoke
npx --yes wrangler@4.168.0 deploy --config wrangler.production.jsonc --dry-run
```

Then deploy the same artifact, with `CLOUDFLARE_ACCOUNT_ID` set to the
Cloudflare account that holds the `hatchtech.dev` zone:

```sh
CLOUDFLARE_ACCOUNT_ID=<account that holds hatchtech.dev> \
npx --yes wrangler@4.168.0 deploy --config wrangler.production.jsonc
```

Flags are read at build time and cannot be changed on a deployed build. Every
flag defaults to off, so a build without the five variables above silently ships
without page sampling, Forms and provider Connect. The production flags are:

| Variable | Effect |
| --- | --- |
| `NUXT_PUBLIC_PAGE_PERFORMANCE_SAMPLES` | Page performance sampling views. |
| `NUXT_PUBLIC_ROLLOUT_FORMS` | Forms surface. |
| `NUXT_PUBLIC_ROLLOUT_FORMS_PILOT` | Forms reads and owner workflow through the API (takes precedence over the plain Forms flag). |
| `NUXT_PUBLIC_ROLLOUT_FORMS_RESPONSES` | Response status and delete controls. |
| `NUXT_PUBLIC_ROLLOUT_PROVIDER_CONNECT` | New Google and Bing connections through the API's provider flow. |

Not enabled in production: `NUXT_PUBLIC_ROLLOUT_FORMS_VERIFICATION` shows only an owner's domain verification on the Websites page and holds every other Forms surface, whatever the other Forms flags say.

Other flags in `nuxt.config.ts` (`rolloutFormsNotifications`,
`rolloutFormsConfirmation`, `rolloutSearchEvidence`, `rolloutComparisons`,
`rolloutComparisonsReadOnly`, `rolloutLifecycle`, `rolloutRemediation`,
`rolloutEvidenceFamilies`, `boundedSavedDetail`) are off in production.

Use `wrangler.jsonc` for the separate public `workers.dev` preview and its
version URLs. Use it to check assets, routes and unauthenticated behavior.
With the API restricted to the production origin, run signed-in checks on the
production hostname.

## Local development

`npm run dev` serves the same client-rendered app at `http://127.0.0.1:3001`
with hot reload. It needs no `.env` and no local server: by default it uses the
deployed API, identity provider and data API. Signed-in work from that origin
needs two things outside this repository: `http://127.0.0.1:3001/auth/callback`
registered as a redirect URI for the dashboard's client at the identity
provider, and the API and data API accepting `http://127.0.0.1:3001` as a
browser origin (CORS). To use local services instead, set
`NUXT_PUBLIC_API_BASE_URL`, `NUXT_PUBLIC_IDENTITY_ISSUER`,
`NUXT_PUBLIC_IDENTITY_CLIENT_ID` and `NUXT_PUBLIC_DATA_URL`.

`npm run static:serve` serves the built artifact with `wrangler dev` on
`http://127.0.0.1:8788`; the browser fixtures in `tests/fixtures` that drive the
whole app run against it with every external service mocked (see
`tests/fixtures/README.md`).

### Sign-in route (htp#139)

`/sign-in` is the only sign-in surface. The route middleware sends signed-out
visitors there with a `redirect` query (same-origin paths only) and returns them
to the page they requested after signing in. `/sign-in` and `/sign-in/*` are
served with `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and
`X-Robots-Tag: noindex` (both `scripts/static-dashboard/_headers` and the
`routeRules['/sign-in/**']` block in `nuxt.config.ts`); keep those headers when
changing either file.

Sign-in itself happens at the identity provider (`https://id.hatchtech.dev`,
OpenID Connect with PKCE). The page only has a "Sign in" button; the provider
returns to `/auth/callback`, a generated page that completes the exchange in
the browser and then goes to the validated return path carried in the sign-in
state. `https://htp.hatchtech.dev/auth/callback` is the redirect URI registered
at the provider. `/auth/*` is served `no-store`, `no-referrer` and `noindex`.
Accounts are by invitation; agents are authorised and revoked in the account
page at the provider.

`/auth/callback` and `/forms/confirm` must stay public: the callback is reached
signed out by definition, and the confirmation link carries its token in
the URL hash, which a redirect would drop. The provider callback paths
(`/auth/google/callback`, `/auth/bing/callback`) only serve the SPA shell in
the static artifact; the real exchange happens on the API host
(`https://htp-api.hatchtech.dev`) and is verified by the integration gate, not
this build.

## History

Everything in this section is a record of how the deployment got here. None of
it is a current instruction: the API is no longer on Fly, and there is no
Supabase project.

The hostname cutover below was completed on 2026-11-25, and the Nitro Fly web
app `htp-web-kerry-hatcher` was then retired. The API's web management bridge and its
`HTP_WEB_MANAGEMENT_HOST` setting were later removed (#138). By December 2026
sign-in had moved from Supabase Auth to OpenID Connect at `https://id.hatchtech.dev`,
data access to `https://htp-data.hatchtech.dev` and the API from Fly to a
Kubernetes cluster, and the server-rendered code path (the Nitro routes under
`server/`, the `Dockerfile`, and the `build`, `start` and `preview` scripts) was
removed from `apps/web`. Routine dashboard releases only rebuild and deploy the
static assets and run the checks under "Build, check and deploy".

The cutover steps, as written at the time (Fly then hosted the API):

1. Record the current Fly release, API origin and provider rollout settings,
   and the dashboard build flags. Configure
   `HTP_DASHBOARD_CORS_ORIGIN=https://htp.hatchtech.dev` on Fly and
   verify the production-origin preflights.
2. Select the Kerry Personal Cloudflare account containing the active
   `hatchtech.dev` zone. Record the existing CNAME target, proxy status and
   TTL. Lower its TTL in advance and allow the previous TTL to expire.
3. During cutover, remove the existing CNAME for `htp.hatchtech.dev` and deploy
   with `npx --yes wrangler@4.168.0 deploy --config wrangler.production.jsonc`.
   The deployment attaches the custom domain. A dry run checks the asset
   package. Domain ownership and certificate readiness are checked at cutover.
4. Verify HTTPS and the exact deployed assets at the production hostname.
   Check sign-in, the signed-in workspace, page sampling and provider status.
   DNS and certificate changes can take time to propagate.

## Rollback

For an asset regression, roll back the Cloudflare deployment to its previous
working version. The Fly web dashboard is retired, so rolling the hostname
back to Fly is no longer possible.

## Forms notification management

Owner Forms notification management is separately default-off:
`NUXT_PUBLIC_ROLLOUT_FORMS_NOTIFICATIONS=true` must be explicitly baked into the
static build, alongside the existing Forms pilot flag. The panel also requires a
successful authenticated pilot eligibility read. The API's separate
`HTP_FORMS_OWNER_NOTIFICATION_API` gate and exact pilot owner/site fence remain
required. This source change enables none of those gates or database grants.
Recipients and delivery jobs use bearer-authenticated owner routes under
`/websites/{id}/forms/{form_id}`; notification management never reads data-API
tables or RPCs directly. Queue acceptance is not delivery. Unknown writes lock all
notification writes until an explicit successful recipients/jobs readback;
operators must also reconcile provider records before uncertain delivery retries.
