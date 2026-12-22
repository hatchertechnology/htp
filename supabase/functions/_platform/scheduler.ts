// The platform scheduler. It replaces the database-side schedules that needed
// pg_net and vault, which a managed PostgreSQL service does not offer.
//
// Every minute it calls each background function with that function's
// secret. Every ten minutes (and at start) it copies the identity provider's
// public signing keys to the data API, so a key rotation at the provider
// needs no deployment. Run exactly one copy.
//
// It logs outcomes only: never a secret, token or response body.

type Job = { name: string; secret: string | undefined; timeoutMs: number };

const base = required("SUPABASE_URL").replace(/\/+$/, "");
const serviceToken = required("SUPABASE_SERVICE_ROLE_KEY");
const keysUrl = Deno.env.get("HTP_IDENTITY_JWKS_URL");
const everyMs = Number(Deno.env.get("HTP_SCHEDULE_INTERVAL_MS") ?? 60_000);
const keysEveryMs = Number(Deno.env.get("HTP_KEYS_INTERVAL_MS") ?? 600_000);

const jobs: Job[] = [
  { name: "google-sync", secret: Deno.env.get("GOOGLE_SYNC_SECRET"), timeoutMs: 150_000 },
  { name: "bing-sync", secret: Deno.env.get("BING_SYNC_SECRET"), timeoutMs: 150_000 },
  { name: "form-notifications", secret: Deno.env.get("FORMS_NOTIFICATION_SECRET"), timeoutMs: 50_000 },
];

function required(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function log(event: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

// A job that keeps failing the same way is logged once, then hourly, and once
// more when it recovers. A function that is switched off answers 503 every
// minute; that must not bury other events.
const lastOutcome = new Map<string, { outcome: string; loggedAt: number }>();
function report(job: string, outcome: string, ms: number) {
  const previous = lastOutcome.get(job);
  const changed = previous?.outcome !== outcome;
  if (!changed && Date.now() - previous!.loggedAt < 3_600_000) return;
  if (outcome === "ok" && !previous) { lastOutcome.set(job, { outcome, loggedAt: Date.now() }); return; }
  lastOutcome.set(job, { outcome, loggedAt: Date.now() });
  log(outcome === "ok" ? "job_recovered" : "job_failed", { job, outcome, ms });
}

async function runJob(job: Job) {
  const started = Date.now();
  try {
    const response = await fetch(`${base}/functions/v1/${job.name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-htp-sync-secret": job.secret! },
      body: "{}",
      signal: AbortSignal.timeout(job.timeoutMs),
    });
    await response.body?.cancel();
    report(job.name, response.ok ? "ok" : `status_${response.status}`, Date.now() - started);
  } catch (error) {
    report(job.name, (error as Error).name, Date.now() - started);
  }
}

export async function refreshKeys(): Promise<boolean> {
  try {
    const provider = await fetch(keysUrl!, { signal: AbortSignal.timeout(15_000) });
    if (!provider.ok) throw new Error(`provider_${provider.status}`);
    const keys = (await provider.json())?.keys;
    // An empty set would sign everyone out. Treat it as a provider fault and keep the current keys.
    if (!Array.isArray(keys) || keys.length === 0) throw new Error("provider_keys_empty");
    const response = await fetch(`${base}/rest/v1/rpc/platform_set_identity_keys`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${serviceToken}` },
      body: JSON.stringify({ p_keys: keys }),
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`data_api_${response.status}`);
    return true;
  } catch (error) {
    log("keys_failed", { error: (error as Error).message });
    return false;
  }
}

// One loop per task, so a slow run delays only its own next run and never overlaps itself.
async function loop(task: () => Promise<unknown>, intervalMs: number) {
  for (;;) {
    const started = Date.now();
    await task();
    await new Promise((resolve) => setTimeout(resolve, Math.max(1_000, intervalMs - (Date.now() - started))));
  }
}

if (import.meta.main) {
  const active = jobs.filter((job) => job.secret);
  log("started", { jobs: active.map((job) => job.name), keys: Boolean(keysUrl) });
  if (keysUrl) {
    // Until the first copy succeeds nobody can sign in, so retry quickly.
    loop(async () => {
      while (!(await refreshKeys())) await new Promise((resolve) => setTimeout(resolve, 5_000));
    }, keysEveryMs);
  }
  for (const job of active) loop(() => runJob(job), everyMs);
}
