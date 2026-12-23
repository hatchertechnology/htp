# Site scans on request and every 48 hours

Date: 2026-12-22. Status: approved 2026-12-22. Covers two repositories: `htp`
and `seosmith`. Roadmap: htp#7, htp#27.

Items marked **(call)** are the author's decisions, not the owner's. They can
be changed at review.

## Why

The Seosmith scanner runs on Thor and should send its results to HTP. Today it
cannot do that for more than one website, and HTP cannot ask for a scan:

- HTP ties each scanner credential to exactly one website
  (`seosmith_bindings.website_id` is the primary key) and refuses a report for
  any other.
- Production has no such row, so every report would be refused today.
- No button, API route or agent tool starts a scan.

The crawler itself is not limited. It accepts any public address, stores jobs
in SQLite, resumes after a restart and retries deliveries.

## Goals

1. Anyone with access to a site in HTP can request a scan of it.
2. Every site is scanned automatically every 48 hours.
3. Only one scan runs at a time, across all sites.
4. One Seosmith worker with one credential serves every site.
5. When Thor is down, scans wait and continue later. Nothing is lost and
   nobody has to step in.

**Not included:** proof that a customer owns a site (access in HTP is enough,
owner's decision); a cancel button; per-site schedules or limits; external link
checks; more than one worker; logged-in or staging scans; browser rendering;
results by email; deleting old reports (see "Storage").

**It has failed if** Thor has to accept new inbound connections, a stuck scan
blocks all others for good, or HTP stores a report for a scan it did not ask
for.

## Approaches

- **A. Thor asks HTP for work (chosen by the owner).** One queue, in HTP's
  database. The worker asks for the next scan when it is free. It uses the
  outbound HTTPS path that deliveries already use. Cost: new code in Seosmith.
- **B. HTP sends work to Thor.** Uses Seosmith's private `/v1/runs` API. It
  needs a Tailscale path from the HTP cluster, Seosmith's token stored there,
  and two queues kept in step.
- Moving the scanner off Thor was ruled out: heavy background work stays there.

## How it works

```
Dashboard / agent --request--> HTP API --> site_scans (HTP database)
                                              ^
Seosmith on Thor --"next scan?" every 30 s----+
      |  crawls the site
      +--"still working" every 60 s---------> HTP API
      +--report (existing route)------------> HTP API --> seosmith_audits
```

### Choosing the next scan

The worker asks only when it holds no queued, running or undelivered scan. In
one transaction, under an advisory lock, HTP picks the first of these:

1. The scan already marked running, if its worker has stopped reporting.
2. The oldest requested scan.
3. The most overdue site.

If another scan is running and its worker is still reporting, or nothing is
due, the answer is "nothing to do".

A site is due when it has no active scan and its last scan finished more than
48 hours ago, or it has never been scanned. So a new site is scanned soon after
it is added. Due sites are worked out at this moment; no timer creates rows.

**(call)** After a failed scan the site is due again in 6 hours, not 48, so one
bad night does not leave a four-day gap. "Failed" includes a saved report that
shows the site could not be read (see "States").

**(call)** Any finished scan, requested or automatic, restarts the 48 hours.

### Requesting a scan

- If the site already has a waiting or running scan, that scan is returned.
- **(call)** A request within 1 hour of the site's last successful scan is
  refused with the time it becomes possible. This stops one site from taking
  all the worker's time.
- "Access" means the rule that already decides who can view the site: today,
  its owner. If site sharing is added later, scans follow it.

### Limits for each scan (call)

`https://<site>/` as the start; 300 pages; 1,000 other files (images, scripts,
styles); 3,600 seconds; 1,000 ms between requests; no external links. They are
set in HTP and sent with the scan, so changing them needs no Seosmith release.

HTP accepts reports up to 4,952,756 bytes. A measured scan of the pilot site
with 57 pages and 1,696 other files made a 3.9 MB report, so much higher limits
would fail on size after a full crawl.

A size failure is any of `report_byte_limit`, `policy_manifest_limit`,
`evidence_extension_limit`, `policy_extension_limit`, `htp_report_limit` or
`report_upload_timeout` (HTP was reached, but five times took too long to
receive, check or save the report). After one, the site's next scan uses half
the pages and half the other files (never under 50 and 100), and later scans
keep the lower numbers. Lowering HTP's own limits reaches every site at its next
scan; raising them does not reach a site that was already scanned.

**These scans use report format `s14-wire-2`.** The format in use today,
`s14-wire-1`, is known to fail on scans of this size. Both sides of `wire-2` are
built and tested but switched off; the rollout switches them on. Its known gaps
(seosmith#66, seosmith#67) show as partial coverage, not as failed scans.

### States

| Stored state | Meaning | Shown as |
|---|---|---|
| `waiting` | Requested, not started | Waiting (with place in line) |
| `running`, reporting | The worker is on it | Scanning |
| `running`, not reporting for 5 minutes | Thor or the network is down | Paused: the scanner is offline |
| `done` | The report is saved | Done (with link) |
| `failed` | Gave up, or the site could not be read; a code says why | Failed (plain reason) |

A report can be saved and the scan still be `failed`. That happens when the
report's outcome is `failed` (for example robots.txt was unavailable), or when
no page answered successfully. The code is `site_unreachable`, the report stays
in the history, and the 6-hour rule applies instead of the 48-hour and 1-hour
rules. Every other saved report makes the scan `done`.

A `done` scan can still have partial coverage. The report's existing coverage
display says so; the scan status does not hide it.

### When things go wrong

- **Thor restarts during a scan.** Seosmith resumes the job from its own
  database, as it does now, and reports again. HTP accepts reports from a
  paused scan. Time offline does not count towards the 3,600 seconds (today it
  does, and a resumed scan can stop at once).
- **Seosmith's database is lost.** The worker asks for work and gets the same
  scan with the same id. It starts it again.
- **A scan keeps crashing the worker.** Seosmith counts how often each job was
  started and not cleanly stopped. On the fifth such start it fails the job
  (`too_many_attempts`) and tells HTP. HTP applies the same limit to handing out
  the same scan, for the case where Seosmith's database is lost each time.
- **HTP is down.** Delivery retries as now. The worker takes no new work
  until the report is accepted or refused. **(call)** After 24 hours of failed
  delivery the worker gives up on that report, so it cannot block the rest.
- **HTP is up, but a report takes too long.** HTP says so with its own error
  codes, apart from "unavailable". The fifth such answer ends the scan as
  `report_upload_timeout`, after about 8 minutes, and the next scan is smaller.
- **The site is renamed or deleted during a scan.** A rename marks the scan
  `failed` (`site_changed`); a delete removes it. The next "still working"
  message is answered with "stop", and the worker cancels its job.
- **The worker is disabled** (the emergency stop). Its next "still working"
  message is answered with "stop", and HTP marks the scan `failed`
  (`stopped_by_operator`). Once enabled again, the worker asks for work as
  usual, and that site is due after 6 hours.
- **The same scan is handed out again after it ended on the worker's side.**
  The worker reports the stored outcome, or delivers the stored report. It does
  not crawl again.

## HTP changes

### Database (one migration)

**`seosmith_workers`**: `id`, `name`, `token_sha256` (unique), `enabled`,
`last_seen_at`. One row for Thor. No access for `anon` or `authenticated`.

**`site_scans`**: `id` (also the Seosmith request id and the delivery id),
`website_id` (cascade delete), `fqdn`, `reason` (`requested` | `scheduled`),
`requested_by`, `state`, `limits` (JSON), `requested_at`, `started_at`,
`last_report_at`, `finished_at`, `attempts`, `error`.

The database itself enforces two rules with partial unique indexes: one active
(`waiting` or `running`) scan per site, and one `running` scan in total.

Functions, all `security definer` with an empty `search_path`:

| Function | Caller | Does |
|---|---|---|
| `request_site_scan(website_id)` | signed-in user | Checks access, creates or returns the scan |
| `site_scan_status(website_id)` | signed-in user | Active scan, last scan, place in line, next automatic time, whether the scanner is offline |
| `claim_site_scan(token)` | service role | Picks the next scan, records `last_seen_at` |
| `report_site_scan(token, id)` | service role | "Still working"; answers continue or stop. A disabled worker always gets stop |
| `fail_site_scan(token, id, code)` | service role | Marks failed; only codes from a fixed list |

**Saving a report.** `commit_seosmith_audit_v4` changes from "the credential
names the website" to "the credential names a worker, and the delivery id names
a scan". It accepts a report only when that scan exists, is `running`, and the
report's request id, website id and host match it. Saving the report and
marking the scan `done` happen in one transaction. An exact repeat of a saved
report still returns its receipt first. An unknown or ended scan is refused
with HTTP 409 and a mismatched report with 422. The worker treats both as final
and does not retry. (Today a mismatch is a 400, which it retries.)

Seosmith's report format requires `binding_generation`. HTP sends 1 for every
scan. The alert and lifecycle series are keyed by it, so it stays constant.

`seosmith_bindings` and the older `/integrations/seosmith/audits` route
(formats 1 and 2) are unused in production. They are left alone; removing them
is a separate clean-up.

### API

| Route | For |
|---|---|
| `POST /websites/{id}/scans` | Request a scan |
| `GET /websites/{id}/scans` | Status |
| `POST /integrations/seosmith/scans/claim` | Worker: 200 with a scan, or 204 |
| `POST /integrations/seosmith/scans/{id}/report` | Worker: still working |
| `POST /integrations/seosmith/scans/{id}/fail` | Worker: gave up |

Worker routes use the same bearer credential as deliveries, and the same
bounded lookup, so an unknown credential costs one small query. The two user
routes are added to the dashboard's CORS allow-list. The delivery route's
credential check reads `seosmith_workers` instead of `seosmith_bindings`.

### Agent tools

`request_website_scan` and `get_website_scan`, with the same rules as the
routes. The tool contract and the plugin's Seosmith skill are updated, because
that skill now says HTP cannot start a scan.

### Dashboard

On the site's Technical SEO section:

```
Technical SEO                                        [ Scan now ]
Last scan: Dec 21, 3:10 PM. Next automatic scan: about Dec 23, 3:10 PM.

Scanning now. Started 4 minutes ago.        (while running)
Waiting. 2 scans are ahead of this one.     (while waiting)
Paused. The scanner is offline. It will continue by itself.
Last scan failed: the site has too many pages for one report. It
will be tried again with fewer pages.
```

The button is disabled while a scan is active. The page checks the status every
15 seconds while a scan is active, and loads the new report when it is done.
**Import JSON report** stays.

## Seosmith changes

- **`HTP_SCANS_URL`** (new, optional) turns the feature on in `serve`. Without
  it, Seosmith behaves as it does now.
- **Asking for work:** every 30 seconds when idle, with back-off up to 5
  minutes on errors. A received scan is checked with the existing
  `CrawlRequest::validate` and saved to SQLite before it starts.
- **Still working:** every 60 seconds from receipt until the report is accepted
  or refused. It runs beside the crawl, so a slow page does not stop it.
- **Stop:** uses the existing cancel path. That path writes a report with
  outcome `cancelled`; for a stopped scan the worker does not deliver it.
- **Time and starts:** the job table gains active seconds, which replace
  `started_at` in the deadline check, and the start count.
- **Giving up:** when a job fails locally or its delivery is refused, the worker
  sends the existing fixed error code. This is retried until HTP answers.
- **`POST /v1/runs`** answers 409 while the feature is on, because HTP owns the
  queue. The status, report and cancel routes stay for the operator.

Which pages are crawled, the rules, private-address blocking and robots handling
do not change.

## Storage

HTP keeps every report, which is its documented policy. 13 sites every 48 hours
is about 2,400 reports a year. Past reports were 0.1 to 1.3 MB and compress
about ten times, so the estimate is a few GB a year at the most. The database
holds 18 MB today. Alerts also stop comparing after 500 reports for one site,
which takes about 2.7 years. Deleting old reports is therefore a later decision,
not part of this work.

## Security

- The worker's credential can take scans and save reports only for scans HTP
  created. It cannot choose a website. HTP stores only its hash.
- Customers can cause traffic to any public site they add. This is accepted,
  and limited by one scan at a time, one request a second, robots.txt, the
  1-hour rule and the invitation-only sign-in.
- Site names are already restricted to host names, and Seosmith checks and pins
  public addresses for each request.
- Error codes are fixed words. No page content or addresses go into scan status
  or logs.
- No new inbound path to Thor and no network policy change.

## Rollout

1. HTP: migration, schema cache reload, API.
2. Register the Thor worker: store the hash of its existing credential. The
   credential itself does not change.
3. Seosmith: confirm its queue is empty and back up its state (existing
   runbook), then deploy the new image with `HTP_SCANS_URL` unset. Enable the
   `s14-wire-2` validator in HTP, then `SEOSMITH_POLICY_WIRE_V2` on Thor.
4. Dashboard and agent tools. Request one scan of the pilot site,
   `www.kerryhatcher.com`; it waits.
5. Set `HTP_SCANS_URL`. The requested scan runs first. Then all 13 sites are
   due, and are scanned one after another: about 13 hours at the most.

**To stop:** disable the worker's row. It gets no work and a running scan is
told to stop. **To go back:** unset `HTP_SCANS_URL`, and set
`SEOSMITH_POLICY_WIRE_V2` to false once no scan is active. Saved reports stay.
This only ends the queue's scans. It does not bring back direct delivery, because
HTP still refuses a report without a running scan; that needs a new migration
that restores the previous `commit_seosmith_audit_v4`.

Merging, the production migration and each deployment need the owner's
approval.

## Checks

- **Database:** two simultaneous claims give one scan; order of choice; 48-hour,
  6-hour and 1-hour rules at their edges; duplicate requests; another user's
  site refused; rename, delete and disabling the worker during a scan; attempts
  limit; saved report of an unreadable site counts as failed; size failure
  lowers both limits; report for an
  unknown, ended or different site's scan refused; repeat delivery accepted.
- **API:** credentials, disabled worker, each status code, CORS, tool contract.
- **Seosmith**, against a stand-in HTP: idle asking and back-off; restart during
  a crawl and during delivery; long time offline does not use up the scan's
  time; fifth crash fails the job; stop; local failure reported; the same scan
  handed out twice is crawled once; feature off changes nothing.
- **Together, locally:** request to saved report with a fixture site.
- **Live:** the pilot scan appears in the dashboard; the worker is stopped
  during a scan, shows as offline, and the scan finishes after it returns; a
  second site waits for the first; an automatic scan runs without a request.

## Left to the builder

File layout, exact JSON names, wording of errors, indexes beyond those named,
and how the "still working" task is structured.
