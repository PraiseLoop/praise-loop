import { query } from "../db";
import {
  GoogleApiError,
  decryptToken,
  googleReviewSyncEnabled,
  markConnectionFailure
} from "../integrations/googleReviews";
import { googleBusinessClient, googleBusinessConfig } from "../integrations/googleBusiness";
import { log } from "../log";
import { entitlementsFor } from "./entitlements";

// Google Business Profile performance metrics (#323 part 2). The contract below is
// shared with the live client in lib/integrations/googleBusiness.ts: that file must
// not import this one, so both sides are structurally typed. The worker stores one
// row per business/day/metric and claims a connection before any provider call,
// mirroring the review sync: one failure backs off for a whole interval instead of
// being retried on every worker tick. Nothing here ever claims a post caused a number.

/** The four metrics the Results card shows. `views` is the sum of Google's four impression metrics. */
export type GooglePerformanceMetric = "views" | "calls" | "websiteClicks" | "directions";
/** One row per day per metric. "views" is the SUM of the four BUSINESS_IMPRESSIONS_* daily metrics
 * (desktop/mobile × maps/search); calls = CALL_CLICKS; websiteClicks = WEBSITE_CLICKS; directions = BUSINESS_DIRECTION_REQUESTS. */
export type GoogleDailyMetric = {
  date: string /* YYYY-MM-DD, the location's calendar day as Google reports it */;
  metric: GooglePerformanceMetric;
  value: number
};
export interface GooglePerformanceClient {
  /** The existing review client returns a plain string; a client returning `{ accessToken }` also works. */
  refreshAccessToken(refreshToken: string): Promise<{ accessToken: string } | string>;
  fetchDailyMetrics(
    accessToken: string,
    locationName: string /* stored as "accounts/<a>/locations/<l>" */,
    range: { start: string; end: string } /* inclusive YYYY-MM-DD */
  ): Promise<GoogleDailyMetric[]>;
}

type Env = Record<string, string | undefined>;

/**
 * A separate switch from review sync: the Performance API may need to be enabled in
 * our Cloud project first, so turning review sync on must not start fetching metrics.
 * Both the worker (claims) and the web (Results card) read this at call time.
 */
export function googlePerformanceEnabled(env: Env = process.env): boolean {
  return env.GOOGLE_PERFORMANCE_SYNC === "1" && googleReviewSyncEnabled(env);
}

/** The live Business Profile client (#323 part 1); it structurally satisfies the contract above. */
export function liveGooglePerformanceClient(): GooglePerformanceClient {
  const config = googleBusinessConfig();
  if (!config) throw new Error("google_business_not_configured");
  return googleBusinessClient({ config });
}

const DEFAULT_INTERVAL_HOURS = 24;
const MIN_INTERVAL_HOURS = 6;
const MAX_INTERVAL_HOURS = 168;
const DEFAULT_BATCH = 3;

export type GoogleMetricsRange = { start: string; end: string };

export type GooglePerformanceCounts = {
  /** Connections claimed this tick (the due ones the worker actually attempted). */
  due: number;
  /** Businesses whose metrics were fetched and stored. */
  fetched: number;
  /** Metric rows upserted, including zeroes Google reported. */
  rows: number;
  /** Claimed rows on a plan without reviewSync, or with no usable business/range. */
  skipped: number;
  failed: number;
  revoked: number;
};

const emptyCounts = (): GooglePerformanceCounts => ({
  due: 0, fetched: 0, rows: 0, skipped: 0, failed: 0, revoked: 0
});

/** Out-of-range numbers are clamped; unparseable ones fall back to the default. */
export function googleMetricsIntervalHours(env: Env = process.env): number {
  const raw = env.GOOGLE_METRICS_INTERVAL_HOURS?.trim();
  if (!raw) return DEFAULT_INTERVAL_HOURS;
  const hours = Number(raw);
  if (!Number.isFinite(hours)) return DEFAULT_INTERVAL_HOURS;
  return Math.min(MAX_INTERVAL_HOURS, Math.max(MIN_INTERVAL_HOURS, hours));
}

/** A positive integer batch, or the default when the value is missing or invalid. */
export function googleMetricsBatchSize(env: Env = process.env): number {
  const raw = env.GOOGLE_METRICS_BATCH?.trim();
  if (!raw) return DEFAULT_BATCH;
  const size = Number(raw);
  if (!Number.isSafeInteger(size) || size < 1) return DEFAULT_BATCH;
  return size;
}

type ConnectionRow = {
  id: string;
  business_id: string | number;
  owner_id: string;
  location_name: string;
  encrypted_refresh_token: string;
};

export type GooglePerformanceDeps = {
  /** An injected client for offline tests; the worker uses the live one. */
  client?: GooglePerformanceClient;
  /** A factory, so tests can assert that no client is built when there is no work. */
  clientFactory?: () => GooglePerformanceClient;
  /** The fetch/store engine, injectable so an unexpected throw can be exercised offline. */
  fetch?: (client: GooglePerformanceClient, conn: ConnectionRow, businessId: number, range: GoogleMetricsRange) => Promise<GoogleDailyMetric[]>;
  env?: Env;
  /** Injectable so the end of the range ("yesterday") can be tested without midnight flakiness. */
  now?: Date;
};

const METRICS = new Set<GooglePerformanceMetric>(["views", "calls", "websiteClicks", "directions"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Discard anything malformed or outside the requested range; a reported zero stays a zero. */
function cleanMetrics(rows: GoogleDailyMetric[] | undefined, range: GoogleMetricsRange): GoogleDailyMetric[] {
  if (!Array.isArray(rows)) return [];
  const byKey = new Map<string, GoogleDailyMetric>();
  for (const row of rows) {
    if (!row || !DAY.test(row.date) || !METRICS.has(row.metric)) continue;
    if (row.date < range.start || row.date > range.end) continue;
    const value = row.value == null ? 0 : Number(row.value);
    if (!Number.isSafeInteger(value) || value < 0) continue;
    byKey.set(`${row.date}:${row.metric}`, { date: row.date, metric: row.metric, value });
  }
  return [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || a.metric.localeCompare(b.metric));
}

/** Decrypt, refresh and fetch. The existing review client returns `Promise<string>`; accept both shapes. */
async function fetchMetrics(
  client: GooglePerformanceClient,
  conn: ConnectionRow,
  businessId: number,
  range: GoogleMetricsRange
): Promise<GoogleDailyMetric[]> {
  const refreshed = await client.refreshAccessToken(decryptToken(conn.encrypted_refresh_token, conn.owner_id, businessId));
  const accessToken = typeof refreshed === "string" ? refreshed : refreshed?.accessToken;
  if (typeof accessToken !== "string" || !accessToken) throw new Error("bad_access_token");
  return client.fetchDailyMetrics(accessToken, conn.location_name, range);
}

/**
 * Claim and fetch at most one batch of due connections, one at a time. Only counts,
 * business ids and short codes are logged — never a token, credential or provider text.
 */
export async function googlePerformanceTick(deps: GooglePerformanceDeps = {}): Promise<GooglePerformanceCounts> {
  const env = deps.env ?? process.env;
  const counts = emptyCounts();
  // With the flag off, touch neither the database nor the provider client.
  if (!googlePerformanceEnabled(env)) return counts;

  const now = deps.now instanceof Date && !Number.isNaN(deps.now.getTime()) ? deps.now : new Date();
  const interval = `${googleMetricsIntervalHours(env)} hours`;
  const batch = googleMetricsBatchSize(env);
  // Claim first, fetch afterwards: SKIP LOCKED keeps a second worker off the same
  // row, and the timestamp is durable even if this process dies mid-fetch. A lapsed
  // plan is claimed too, so it waits an interval instead of being re-read each tick.
  const claimed = (await query<ConnectionRow>(
    `UPDATE google_connections SET last_metrics_attempt_at=now()
     WHERE id IN (
       SELECT id FROM google_connections
       WHERE status='active' AND encrypted_refresh_token IS NOT NULL
         AND coalesce(last_metrics_attempt_at,'-infinity'::timestamptz) < now() - $1::interval
       ORDER BY coalesce(last_metrics_attempt_at,'-infinity'::timestamptz), id
       FOR UPDATE SKIP LOCKED
       LIMIT $2
     )
     RETURNING id,business_id,owner_id,location_name,encrypted_refresh_token`,
    [interval, batch]
  )).rows;
  counts.due = claimed.length;
  if (!claimed.length) return counts;

  let client: GooglePerformanceClient | undefined = deps.client;
  const metricsClient = (): GooglePerformanceClient => {
    if (!client) client = deps.clientFactory ? deps.clientFactory() : liveGooglePerformanceClient();
    return client;
  };

  for (const row of claimed) {
    const businessId = Number(row.business_id);
    try {
      // The same entitlement the review sync uses: a free or lapsed plan is skipped,
      // never deleted, and checked again after the interval.
      if (!(await entitlementsFor(row.owner_id)).limits.reviewSync) {
        counts.skipped += 1;
        continue;
      }
      // Both ends are calendar days in the business timezone. With no rows yet we
      // backfill 90 days; otherwise we overlap seven days so Google's late
      // corrections overwrite what we stored earlier.
      const bounds = (await query<{ start_day: string; end_day: string }>(
        `SELECT to_char(
                   CASE WHEN m.max_day IS NULL
                     THEN (($2::timestamptz AT TIME ZONE b.timezone)::date - interval '89 days')::date
                     ELSE LEAST((m.max_day - interval '7 days')::date,
                                (($2::timestamptz AT TIME ZONE b.timezone)::date - 1)::date)
                   END, 'YYYY-MM-DD') AS start_day,
                 to_char((($2::timestamptz AT TIME ZONE b.timezone)::date - 1)::date, 'YYYY-MM-DD') AS end_day
           FROM businesses b
           LEFT JOIN (SELECT business_id, max(day) AS max_day FROM google_daily_metrics WHERE business_id=$1 GROUP BY business_id) m
             ON m.business_id=b.id
           WHERE b.id=$1`,
        [businessId, now.toISOString()]
      )).rows[0];
      if (!bounds) { counts.skipped += 1; continue; }
      const range = { start: bounds.start_day, end: bounds.end_day };
      const rows = await (deps.fetch ?? fetchMetrics)(metricsClient(), row, businessId, range);
      const cleaned = cleanMetrics(rows, range);
      for (const metric of cleaned) {
        await query(
          `INSERT INTO google_daily_metrics(business_id,day,metric,value) VALUES($1,$2,$3,$4)
           ON CONFLICT(business_id,day,metric) DO UPDATE SET value=EXCLUDED.value, fetched_at=now()`,
          [businessId, metric.date, metric.metric, metric.value]
        );
      }
      counts.fetched += 1;
      counts.rows += cleaned.length;
    } catch (error) {
      if (error instanceof GoogleApiError && error.code === "invalid_grant") {
        // Reuse the review sync's guarded revoke path: a reconnect made while this
        // request was in flight cannot be revoked by a stale credential.
        await markConnectionFailure({ id: row.id, encryptedRefreshToken: row.encrypted_refresh_token }, "revoked", "access_revoked");
        counts.revoked += 1;
      } else {
        // One broken connection must not stop the batch. The claim above already
        // backs it off for a whole interval.
        counts.failed += 1;
        const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
        log.warn("google_metrics_failed", {
          businessId,
          errorName: error instanceof Error ? error.name : typeof error,
          errorCode: typeof code === "string" || typeof code === "number" ? String(code).slice(0, 40) : "none"
        });
      }
    }
  }
  return counts;
}
