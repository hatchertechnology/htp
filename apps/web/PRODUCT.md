# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Nuxt and Nuxt UI frontend, built as a static client-rendered app and served by Cloudflare at htp.hatchtech.dev (no web server of its own). Rust API at htp-api.hatchtech.dev on a Kubernetes cluster. OpenID Connect sign-in at id.hatchtech.dev. PostgreSQL website records behind the data API (PostgREST and platform functions) at htp-data.hatchtech.dev.
Google Analytics Data API, Search Console and URL Inspection, PageSpeed Insights, Chrome UX Report, Google Business Profile APIs.

History: until 2026-11-25 the dashboard was also a server-rendered Nuxt app on Fly, and until December 2026 sign-in and data access went through Supabase. Neither is part of the product now.

## Product Purpose

Help users review overall performance for their client websites by selecting a
website and reading real Google Analytics data in one clear dashboard.

## Capabilities and Constraints

- The selected website and date range persist per signed-in user; the Forms page manages forms and a sortable, filterable submissions table for the selected website; signed-out users sign in on a dedicated page and return to the page they requested.
- Users can create, list, rename and delete their own website records.
- Owners can attach a public GitHub repository and optional branch to each FQDN through UI, REST, or MCP. Background polling stores commit dates and observation times; pausing/replacing links preserves history. Website change history uses the selected reporting dates, and commits do not imply deployments.
- Overview shows live GitHub issues labeled HTP from the latest linked public repository, with open/closed/all filters, pagination, update dates, and GitHub links. Issues are independent of reporting dates and Google connections; public GitHub request limits apply.
- Each website can have a numeric GA4 property binding; Google checks report access.
- Browser users connect their own Google account using read-only Analytics and Search Console OAuth.
- Overview includes a combined Search/onsite timeline with separate labeled metric scales, every saved primary-branch commit marker in the selected dates, selectable commit details, and an accessible daily table. Commit pagination is fully loaded; gaps remain missing rather than zero. Provider daily timezones are explicit; timestamps display in the viewer's timezone with a zone label; daily buckets remain UTC.
- Overview leads with Search Console clicks, impressions, CTR, position, daily search trends, top queries and landing pages. The user explicitly requested Search first.
- URL Inspection reads indexed status, crawl and canonical information for one page. All integrations are read-only.
- Conversion reporting includes configured GA4 key events, aggregate session conversion rates, revenue, daily trends, landing pages, channels, and event names.
- Daily mobile/desktop PageSpeed homepage audits and origin-level CrUX observations are stored with history. Missing CrUX coverage is explicit.
- Users can track multiple authorized Business Profile locations per website. Hourly snapshots preserve profile contents and local performance; field changes retain before/after JSON and observation times.
- A daily comparison table aligns observed profile changes with saved traffic, search, conversions, local actions, and mobile PageSpeed/CrUX observations. Provider timezones and overlapping CrUX windows remain explicit.
- Business Profile requires Google API approval and business.manage consent; the application reads profiles and metrics without editing them.
- Onsite reporting includes aggregate users, sessions, views and engagement, a daily traffic
  chart, acquisition channels, top pages, and device shares for a date range.
- The database isolates website records by owner. Google refresh credentials are
  encrypted in service-only database storage bound to that owner. A scheduled
  platform function collects hourly snapshots, including while the user is signed out.
- Dashboards read saved reports and show freshness, queued work, and sync errors.
  Disconnecting Google stops updates across devices and keeps report history.
- Authentication, empty reports, thresholds, connection failures and quota errors
  must be explicit. No synthetic metrics appear in the application.
- The Rust API is at htp-api.hatchtech.dev (a Kubernetes cluster; not Fly). Developer tools remain
  accessible under /developer but are not primary dashboard navigation.

## Users

Website managers reviewing client performance and deciding what to investigate.
Google Search performance comes first; detailed acquisition and content reports support it.

## Brand Commitments

Hatch / The Hatch Tech Platform. The user requested a new visual identity and chose
Operations Desk with a search-first overview (extended from the original traffic-first composition): navy, ivory, rust, fine rules.
