// Offline provider transport: real adapters, deliberate sparse daily availability.
import { fetchReport as googleReport } from "../../functions/google-sync/google.ts";
import { fetchReport as bingReport } from "../../functions/bing-sync/bing.ts";
let buffer = "";
const lineReader = Deno.stdin.readable.pipeThrough(new TextDecoderStream())
  .pipeThrough(
    new TransformStream<string, string>({
      transform(chunk, controller) {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop()!;
        for (const line of lines) controller.enqueue(line);
      },
    }),
  );
for await (const line of lineReader) {
  const { provider, job, today, ages } = JSON.parse(line);
  const days = ages.map((n: number) =>
    new Date(Date.parse(today + "T00:00:00Z") - n * 86400000).toISOString()
      .slice(0, 10)
  );
  const fetcher: typeof fetch = async (url, opts) => {
    const address = String(url);
    if (provider === "bing") {
      const method = new URL(address).pathname.split("/").pop();
      const d = method === "GetUserSites"
        ? [{ Url: "https://" + job.fqdn + "/", IsVerified: true }]
        : method === "GetRankAndTrafficStats"
        ? days.map((Date: string) => ({ Date, Clicks: 7, Impressions: 14 }))
        : [];
      return Response.json({ d });
    }
    const body = JSON.parse(String(opts?.body));
    if (address.includes("analyticsdata.googleapis.com")) {
      return Response.json({
        reports: body.requests.map((r: Record<string, any>) => ({
          metricHeaders: r.metrics,
          ...(r.dimensions ? { dimensionHeaders: r.dimensions } : {}),
          rows: r.dimensions?.[0]?.name === "date"
            ? days.filter((d: string) =>
              d >= r.dateRanges[0].startDate && d <= r.dateRanges[0].endDate
            ).map((d: string) => ({
              dimensionValues: [{ value: d.replaceAll("-", "") }],
              metricValues: r.metrics.map(() => ({ value: "7" })),
            }))
            : [],
        })),
      });
    }
    if (address.includes("/searchAnalytics/query")) {
      return Response.json({
        rows: body.dimensions?.[0] === "date"
          ? days.filter((d: string) => d >= body.startDate && d <= body.endDate)
            .map((d: string) => ({
              keys: [d],
              clicks: 7,
              impressions: 14,
              ctr: .5,
              position: 3,
            }))
          : [],
      });
    }
    throw new Error("unexpected provider fixture URL");
  };
  const data = provider === "bing"
    ? await bingReport(job, "offline-fixture", fetcher)
    : await googleReport(job, "offline-fixture", fetcher);
  console.log(JSON.stringify(data));
}
