import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { databaseFixture } from "../support/db-fixture";
import { setOwnerPlan } from "../../lib/services/entitlements";
import { connect, GoogleApiError } from "../../lib/integrations/googleReviews";
import {
  googleMetricsBatchSize,
  googleMetricsIntervalHours,
  googlePerformanceEnabled,
  googlePerformanceTick,
  type GoogleDailyMetric,
  type GooglePerformanceClient
} from "../../lib/services/googlePerformance";

// Offline worker-schedule tests: the client is injected, every owner and day is
// synthetic, and no provider endpoint is ever reached. The flag is read at call time.
const ENV = {
  GOOGLE_PERFORMANCE_SYNC: "1",
  GOOGLE_REVIEW_SYNC: "1",
  GOOGLE_CLIENT_ID: "synthetic-google-client",
  GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
  GOOGLE_TOKEN_KEY: "",
  NEXTAUTH_URL: "http://localhost"
};
const ZERO = { due: 0, fetched: 0, rows: 0, skipped: 0, failed: 0, revoked: 0 };
const rangeOf = (start: string, end: string) => ({ start, end });
const rowsOf = (range: { start: string; end: string }, value = 1): GoogleDailyMetric[] => [
  { date: range.start, metric: "views", value },
  { date: range.end, metric: "views", value: 2 },
  { date: range.end, metric: "calls", value: 0 },
  { date: range.end, metric: "websiteClicks", value: 3 },
  { date: range.end, metric: "directions", value: 4 }
];

type Calls = { built: number; refresh: number; locations: string[]; ranges: { start: string; end: string }[] };
type FakeOptions = {
  rows?: (range: { start: string; end: string }) => GoogleDailyMetric[];
  failOn?: (location: string) => Error | undefined;
  refreshError?: Error;
  tokenObject?: boolean;
};
function fake(options: FakeOptions = {}) {
  const calls: Calls = { built: 0, refresh: 0, locations: [], ranges: [] };
  const client: GooglePerformanceClient = {
    async refreshAccessToken() {
      calls.refresh += 1;
      if (options.refreshError) throw options.refreshError;
      // The existing review client returns a plain string; both shapes must work.
      return options.tokenObject ? { accessToken: "synthetic-access-token" } : "synthetic-access-token";
    },
    async fetchDailyMetrics(_accessToken, location, range) {
      calls.locations.push(location);
      calls.ranges.push({ ...range });
      const failure = options.failOn?.(location);
      if (failure) throw failure;
      return options.rows ? options.rows(range) : rowsOf(range);
    }
  };
  return { client, factory: () => { calls.built += 1; return client; }, calls };
}

async function main() {
  const savedKey = process.env.GOOGLE_TOKEN_KEY;
  process.env.GOOGLE_TOKEN_KEY = randomBytes(32).toString("base64");
  ENV.GOOGLE_TOKEN_KEY = process.env.GOOGLE_TOKEN_KEY;
  let fixtureRan = false;
  try {
    await databaseFixture(async c => {
      fixtureRan = true;
      const holdAll = () => c.query("UPDATE google_connections SET last_metrics_attempt_at=now()");
      const makeDue = (businessId: number, ago = "25 hours") =>
        c.query("UPDATE google_connections SET last_metrics_attempt_at=now()-$1::interval WHERE business_id=$2", [ago, businessId]);
      const attemptOf = async (businessId: number) =>
        (await c.query<{ last_metrics_attempt_at: Date | null }>("SELECT last_metrics_attempt_at FROM google_connections WHERE business_id=$1", [businessId])).rows[0].last_metrics_attempt_at;
      const connectionOf = async (businessId: number) =>
        (await c.query<{ status: string; token: string | null }>(
          "SELECT status,encrypted_refresh_token token FROM google_connections WHERE business_id=$1", [businessId])).rows[0];
      const day = async (expression: string) =>
        (await c.query<{ d: string }>(`SELECT to_char(${expression},'YYYY-MM-DD') AS d`)).rows[0].d;
      const metricsFor = async (businessId: number) =>
        (await c.query<{ day: string; metric: string; value: number }>(
          "SELECT to_char(day,'YYYY-MM-DD') AS day,metric,value FROM google_daily_metrics WHERE business_id=$1 ORDER BY day,metric", [businessId])).rows;

      const paid = async (owner: string): Promise<number> => {
        await c.query("INSERT INTO auth_users(id,email) VALUES($1,$2)", [owner, `${owner}@example.invalid`]);
        const business = Number((await c.query(
          "INSERT INTO businesses(owner_id,name,timezone) VALUES($1,$2,'UTC') RETURNING id",
          [owner, `Synthetic ${owner}`]
        )).rows[0].id);
        await setOwnerPlan(owner, "pro", { reason: "Synthetic metrics plan" });
        await connect(owner, business, `accounts/1/locations/${business}`, `synthetic-refresh-${owner}`);
        return business;
      };

      // The switch is independent: review sync alone is not enough.
      assert.equal(googlePerformanceEnabled(ENV), true);
      assert.equal(googlePerformanceEnabled({ ...ENV, GOOGLE_PERFORMANCE_SYNC: undefined }), false);
      assert.equal(googlePerformanceEnabled({ ...ENV, GOOGLE_PERFORMANCE_SYNC: "0" }), false);
      assert.equal(googlePerformanceEnabled({ ...ENV, GOOGLE_REVIEW_SYNC: undefined }), false);
      assert.equal(googlePerformanceEnabled({ ...ENV, GOOGLE_CLIENT_SECRET: undefined }), false);
      assert.equal(googleMetricsIntervalHours({}), 24);
      assert.equal(googleMetricsIntervalHours({ GOOGLE_METRICS_INTERVAL_HOURS: "48" }), 48);
      assert.equal(googleMetricsIntervalHours({ GOOGLE_METRICS_INTERVAL_HOURS: "2" }), 6);
      assert.equal(googleMetricsIntervalHours({ GOOGLE_METRICS_INTERVAL_HOURS: "999" }), 168);
      assert.equal(googleMetricsIntervalHours({ GOOGLE_METRICS_INTERVAL_HOURS: "garbage" }), 24);
      assert.equal(googleMetricsBatchSize({}), 3);
      assert.equal(googleMetricsBatchSize({ GOOGLE_METRICS_BATCH: "5" }), 5);
      assert.equal(googleMetricsBatchSize({ GOOGLE_METRICS_BATCH: "0" }), 3);
      assert.equal(googleMetricsBatchSize({ GOOGLE_METRICS_BATCH: "two" }), 3);

      // Flag-off ticks touch neither the database nor a client.
      const off = fake();
      assert.deepEqual(await googlePerformanceTick({ env: { ...ENV, GOOGLE_PERFORMANCE_SYNC: undefined }, clientFactory: off.factory }), ZERO);
      assert.equal(off.calls.built, 0);
      const beforeAny = await c.query("SELECT count(*)::int n FROM google_daily_metrics");
      assert.equal(beforeAny.rows[0].n, 0);
      const noWork = fake();
      assert.deepEqual(await googlePerformanceTick({ env: ENV, clientFactory: noWork.factory }), ZERO, "nothing due yet");
      assert.equal(noWork.calls.built, 0, "an empty due set builds no client");

      const paidIds: number[] = [];
      for (const owner of ["gp-a", "gp-b", "gp-c", "gp-d", "gp-e", "gp-f"]) paidIds.push(await paid(owner));
      const [a, b, cBiz, d, e, f] = paidIds;
      const freeOwner = "gp-free";
      const lapsedOwner = "gp-lapsed";
      await c.query("INSERT INTO auth_users(id,email) VALUES($1,$2),($3,$4)", [freeOwner, `${freeOwner}@example.invalid`, lapsedOwner, `${lapsedOwner}@example.invalid`]);
      const businessOf = async (owner: string) => Number((await c.query(
        "INSERT INTO businesses(owner_id,name,timezone) VALUES($1,$2,'UTC') RETURNING id", [owner, `Synthetic ${owner}`]
      )).rows[0].id);
      const freeBiz = await businessOf(freeOwner);
      const lapsedBiz = await businessOf(lapsedOwner);
      await connect(freeOwner, freeBiz, `accounts/1/locations/${freeBiz}`, "synthetic-refresh-free");
      await connect(lapsedOwner, lapsedBiz, `accounts/1/locations/${lapsedBiz}`, "synthetic-refresh-lapsed");
      await setOwnerPlan(lapsedOwner, "pro", {
        expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000), reason: "Synthetic expired plan"
      });

      // Free and lapsed owners are claimed and skipped, not deleted: they wait a
      // whole interval instead of being re-read on every tick.
      await holdAll();
      await makeDue(freeBiz);
      await makeDue(lapsedBiz);
      const skippedClient = fake();
      const skipped = await googlePerformanceTick({ env: ENV, client: skippedClient.client });
      assert.deepEqual([skipped.due, skipped.skipped, skipped.fetched], [2, 2, 0]);
      assert.deepEqual(await googlePerformanceTick({ env: ENV, client: skippedClient.client }), ZERO, "not re-read before the interval");
      assert.equal(skippedClient.calls.ranges.length, 0);
      assert.deepEqual(await metricsFor(freeBiz), []);
      assert.equal((await connectionOf(freeBiz)).status, "active");
      await setOwnerPlan(freeOwner, "pro", { reason: "Synthetic upgrade" });
      await setOwnerPlan(lapsedOwner, "pro", { reason: "Synthetic renewal" });
      await makeDue(freeBiz);
      await makeDue(lapsedBiz);
      const restored = await googlePerformanceTick({ env: ENV, client: fake({ tokenObject: true }).client });
      assert.deepEqual([restored.due, restored.fetched], [2, 2], "both object and string access-token shapes work");

      // Due is decided by the metrics interval, independent of the review interval.
      await holdAll();
      await makeDue(a, "2 hours");
      await makeDue(b, "25 hours");
      const intervalClient = fake();
      const byInterval = await googlePerformanceTick({ env: ENV, client: intervalClient.client });
      assert.deepEqual([byInterval.due, byInterval.fetched], [1, 1], "2 hours is not due at 24 hours");
      assert.deepEqual(intervalClient.calls.locations, [`accounts/1/locations/${b}`]);
      await holdAll();
      await makeDue(a, "7 hours");
      assert.equal((await googlePerformanceTick({ env: { ...ENV, GOOGLE_METRICS_INTERVAL_HOURS: "6" }, client: fake().client })).due, 1, "a six-hour interval makes seven hours due");
      await holdAll();
      await makeDue(a, "7 hours");
      assert.equal((await googlePerformanceTick({ env: ENV, client: fake().client })).due, 0, "seven hours is not due at 24");

      // A claim is durable: after a tick the row backs off until the interval passes.
      await holdAll();
      await makeDue(e, "25 hours");
      const claimed = await googlePerformanceTick({ env: ENV, client: fake().client });
      assert.deepEqual([claimed.due, claimed.fetched], [1, 1]);
      assert.ok(await attemptOf(e), "the attempt is recorded before the provider call");
      assert.deepEqual(await googlePerformanceTick({ env: ENV, client: fake().client }), ZERO, "no immediate retry");
      await makeDue(e, "25 hours");
      assert.equal((await googlePerformanceTick({ env: ENV, client: fake().client })).due, 1);

      // At most GOOGLE_METRICS_BATCH connections are claimed in one tick.
      await holdAll();
      for (const id of [a, b, cBiz, d]) await makeDue(id);
      const firstBatch = await googlePerformanceTick({ env: { ...ENV, GOOGLE_METRICS_BATCH: "2" }, client: fake().client });
      assert.deepEqual([firstBatch.due, firstBatch.fetched], [2, 2]);
      const secondBatch = await googlePerformanceTick({ env: ENV, client: fake().client });
      assert.deepEqual([secondBatch.due, secondBatch.fetched], [2, 2]);
      assert.equal((await googlePerformanceTick({ env: ENV, client: fake().client })).due, 0, "claimed rows are not retried");

      // No rows yet: backfill 90 days ending yesterday. Once rows exist, overlap
      // seven days from the latest stored day so Google's late corrections land.
      const yesterday = await day("(now() AT TIME ZONE 'UTC')::date - 1");
      const ninety = await day("(now() AT TIME ZONE 'UTC')::date - 89");
      await c.query("DELETE FROM google_daily_metrics WHERE business_id=$1", [f]);
      await holdAll();
      await makeDue(f);
      const backfill = fake();
      const firstRun = await googlePerformanceTick({ env: ENV, client: backfill.client });
      assert.deepEqual([firstRun.due, firstRun.fetched], [1, 1]);
      assert.deepEqual(backfill.calls.ranges, [rangeOf(ninety, yesterday)], "first run is 90 days inclusive");

      const overlapDay = await day("(now() AT TIME ZONE 'UTC')::date - 10");
      const overlapStart = await day("(now() AT TIME ZONE 'UTC')::date - 17");
      await c.query("DELETE FROM google_daily_metrics WHERE business_id=$1", [d]);
      await c.query(
        "INSERT INTO google_daily_metrics(business_id,day,metric,value,fetched_at) VALUES($1,$2,'views',99,now()-interval '10 days')",
        [d, overlapDay]
      );
      const staleAt = (await c.query<{ fetched_at: Date }>(
        "SELECT fetched_at FROM google_daily_metrics WHERE business_id=$1 AND day=$2 AND metric='views'", [d, overlapDay]
      )).rows[0].fetched_at;
      await holdAll();
      await makeDue(d);
      const overlap = fake({ rows: range => [
        // Google corrects the day we already stored seven days ago from its latest.
        { date: overlapDay, metric: "views" as const, value: 7 },
        ...rowsOf(range, 7)
      ] });
      const corrected = await googlePerformanceTick({ env: ENV, client: overlap.client });
      assert.equal(corrected.fetched, 1);
      assert.deepEqual(overlap.calls.ranges, [rangeOf(overlapStart, yesterday)], "later runs overlap seven days");
      const overwritten = (await c.query<{ value: number; fetched_at: Date }>(
        "SELECT value,fetched_at FROM google_daily_metrics WHERE business_id=$1 AND day=$2 AND metric='views'", [d, overlapDay]
      )).rows[0];
      assert.equal(overwritten.value, 7, "Google's correction overwrites the stored value");
      assert.ok(overwritten.fetched_at.getTime() > staleAt.getTime(), "fetched_at is refreshed on conflict");
      assert.ok((await metricsFor(d)).some(row => row.metric === "calls" && row.value === 0), "a reported zero is stored");

      // Revoked consent uses the review sync's guarded path: the token is dropped
      // and the row is no longer due.
      await holdAll();
      await makeDue(cBiz);
      const revoked = await googlePerformanceTick({
        env: ENV,
        client: fake({ refreshError: new GoogleApiError(400, "invalid_grant") }).client
      });
      assert.deepEqual([revoked.due, revoked.revoked], [1, 1]);
      const revokedRow = await connectionOf(cBiz);
      assert.deepEqual([revokedRow.status, revokedRow.token], ["revoked", null]);
      await holdAll();
      assert.equal((await googlePerformanceTick({ env: ENV, client: fake().client })).due, 0, "a revoked connection is not due");

      // One broken business cannot stop the rest of the batch.
      await holdAll();
      await makeDue(a);
      await makeDue(b);
      const resilient = await googlePerformanceTick({
        env: ENV,
        client: fake({ failOn: location => location === `accounts/1/locations/${a}` ? new Error("synthetic provider failure") : undefined }).client
      });
      assert.deepEqual([resilient.due, resilient.failed, resilient.fetched], [2, 1, 1]);
      assert.ok((await metricsFor(b)).length > 0, "the next business still stored its metrics");
      assert.ok(await attemptOf(a), "the failing row was claimed too");

      // Reconnecting the same location keeps its days and clears the claim so it refreshes
      // promptly; switching to another location drops the old location's days.
      const eOwner = (await c.query<{ owner_id: string }>("SELECT owner_id FROM google_connections WHERE business_id=$1", [e])).rows[0].owner_id;
      await c.query("INSERT INTO google_daily_metrics(business_id,day,metric,value) VALUES($1,'2026-11-01','views',5) ON CONFLICT DO NOTHING", [e]);
      await c.query("UPDATE google_connections SET last_metrics_attempt_at=now() WHERE business_id=$1", [e]);
      await connect(eOwner, e, `accounts/1/locations/${e}`, "synthetic-refresh-again");
      assert.ok((await metricsFor(e)).length > 0, "same location keeps its days");
      assert.equal(await attemptOf(e), null, "reconnect clears the metrics claim");
      await connect(eOwner, e, `accounts/1/locations/other-${e}`, "synthetic-refresh-moved");
      assert.deepEqual(await metricsFor(e), [], "another location drops the old location's days");

      // Rows follow the business, so deleting a business (as account deletion does)
      // removes its metrics; nothing is orphaned.
      const beforeDelete = (await metricsFor(b)).length;
      assert.ok(beforeDelete > 0);
      await c.query("DELETE FROM businesses WHERE id=$1", [b]);
      assert.deepEqual(await metricsFor(b), []);
      await c.query("DELETE FROM businesses WHERE owner_id='gp-d'");
      await c.query("DELETE FROM auth_users WHERE id='gp-d'");
      assert.deepEqual(await metricsFor(d), [], "deleting the owner cascades through the business");
    });
  } finally {
    if (savedKey === undefined) delete process.env.GOOGLE_TOKEN_KEY;
    else process.env.GOOGLE_TOKEN_KEY = savedKey;
  }
  if (!fixtureRan) console.log("Google performance Postgres fixture skipped: set TEST_DATABASE_URL");
  console.log("google performance schedule tests passed (injected client, no live calls)");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
