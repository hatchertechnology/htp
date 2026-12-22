# Local saved-detail checks (retired)

The scripts that lived here (`run.sh`, `check.mjs`, `failure-browser.mjs`, `deadline.mjs`) tested the server-rendered dashboard's same-origin proxy routes: the bounded `/api/websites/{id}/seo/audits/{run}/dashboard` route, its parity with the older `/api/.../seo/audits/{run}` proxy, and that proxy's handling of delayed, empty, cut, non-JSON and wrong-shape upstream responses and of its 120-second deadline.

Those routes were removed with the dashboard's server (`apps/web/server`). The dashboard is now a static app that reads saved runs straight from the API, so there is no proxy left to test and no replacement was written here.

What still applies is covered elsewhere:

* The API's saved-detail read, owner and nonowner: `scripts/remediation-native/run.sh` imports the same two reports through the API and reads them back in the built dashboard.
* The dashboard's display and exact-byte download of a saved run, and its handling of failed or malformed reads: `apps/web/tests/fixtures/check-s14-saved-display.mjs` and `check-saved-coverage.mjs` (see `apps/web/tests/fixtures/README.md`).

The scripts remain in git history (last present at commit `eceac61`).
