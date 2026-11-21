# Disconnected-interval recovery acceptance

Run from the repository root with Podman, Python 3 and Deno available:

```sh
python supabase/benchmarks/history-reconnect/run.py
```

`DENO_BIN` may point to Deno when it is absent from the test terminal's PATH.
The test creates and removes its own PostgreSQL 17.11 container with network
disabled and cron launch disabled. It applies the full migration chain, uses
synthetic identities only, and never connects to a hosted database or provider.

The real Google/Bing adapters receive an injected offline provider transport.
Actual SQL scheduler claims, leases, completion functions, snapshot triggers,
canonical rows and authenticated stored-history reads are exercised. No OAuth
credentials, encrypted production grants, HTTP gateway, browser or Edge Function
deployment is involved.

The fixture starts disconnected with three retained days for each of Analytics,
Conversions, Search and Bing. After reconnecting with a new generation, the
provider offers only sparse previously missing days. Assertions cover:

- No claims while disconnected and no job row changes from arbitrary-range views.
- Every older supported date scheduled in bounded recovery windows: days 29–365
  for Analytics/Conversions and 29–480 for Search, plus current rolling work.
- Actual adapter responses ingested through completion/normalization; omitted
  provider days stay missing, while newly available days become visible.
- Exact preservation of prior canonical rows and immutable snapshot hashes.
- Another disconnect/reconnect generation recovers a previously omitted day
  without altering any of the first recovery's retained rows.

The scheduler intentionally does not repeatedly revisit successful partial
recovery windows in the same generation. A new connection generation makes those
gaps eligible again. Provider retention/availability outside the supported
horizons, scheduling under production queue contention, real OAuth, actual cron
cadence and HTTP/browser behavior are outside this disposable proof.

`result.json` records the successful reviewed-source acceptance observation; it
contains no production identifiers or content. No production implementation was
changed by this acceptance harness.
