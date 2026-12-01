import { query } from "../db";
import { RESULTS_PERIODS, type ResultsPeriod } from "../resultsPeriods";
import { entitlementsFor } from "./entitlements";
import { googlePerformanceEnabled } from "./googlePerformance";

export { RESULTS_PERIODS } from "../resultsPeriods";
export type { ResultsPeriod } from "../resultsPeriods";

type Env = Record<string, string | undefined>;

export type GoogleDay = {
  /** Calendar day in the business's timezone, YYYY-MM-DD. */
  day: string;
  views: number;
  calls: number;
  websiteClicks: number;
  directions: number;
};

export type Results = {
  period: ResultsPeriod;
  /** Local calendar days on which a post went out in this period (owner-reported shares or sent claims). */
  postedDays: string[];
  posts: {
    /** Drafts created in the period, excluding duplicates. */
    made: number;
    /** Distinct drafts with an append-only transition to `approved` in the period. */
    approved: number;
    /** Owner-reported `shared` or automatically published drafts, counted once each. */
    posted: number;
    /** Distinct reviews quoted by drafts posted in the period. */
    turnedIntoPosts: number;
  };
  reviews: {
    new: number;
    /** Average of every review up to the period end. */
    average: number | null;
    /** Average up to the period start, only when both sides have at least 3 reviews. `trend` is false when it equals `average`. */
    startingAverage: number | null;
    trend: boolean;
  };
  /** Google's own numbers, never attributed to a post. Null when not available for this owner/period. */
  google: {
    views: number;
    calls: number;
    websiteClicks: number;
    directions: number;
    /** Latest day included in the sums, `YYYY-MM-DD` in the business's calendar. */
    lastDay: string;
    /** One row per stored day, oldest first; the chart reads this, never an invented value. */
    daily: GoogleDay[];
  } | null;
  /** Whether Google numbers are switched on at all; the page only invites owners to connect when they are. */
  googleOffered: boolean;
  empty: boolean;
};

type ResultRow = {
  posted_days: string[];
  made: number;
  approved: number;
  posted: number;
  turned_into_posts: number;
  new_reviews: number;
  average: number | null;
  starting_average: number | null;
};

const MIN_TREND_REVIEWS = 3;

type GoogleRow = {
  owner_id: string;
  row_count: number;
  views: number;
  calls: number;
  website_clicks: number;
  directions: number;
  last_day: string | null;
};

// The same business-local calendar bounds are used for the totals and the daily
// series, so a switch between them cannot change which days are included.
const GOOGLE_BOUNDS = `
   WITH bounds AS (
     SELECT b.timezone,
       CASE
         WHEN $2 = 'all_time' THEN NULL::date -- Google's history, incl. the 90-day backfill before the business joined
         WHEN $2 = 'last_month' THEN (date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone)) - interval '1 month')::date
         ELSE date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone))::date
       END AS from_day,
       CASE
         WHEN $2 = 'all_time' THEN NULL::date
         WHEN $2 = 'last_month' THEN date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone))::date
         ELSE (date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone)) + interval '1 month')::date
       END AS to_day
     FROM businesses b WHERE b.id = $1
   )`;

type GoogleDayRow = { day: string; views: number; calls: number; website_clicks: number; directions: number };

async function googleDailyFor(businessId: number, period: ResultsPeriod, now: Date): Promise<GoogleDay[]> {
  const { rows } = await query<GoogleDayRow>(
    `${GOOGLE_BOUNDS}
     SELECT to_char(m.day, 'YYYY-MM-DD') AS day,
       coalesce(sum(m.value) FILTER (WHERE m.metric='views'), 0)::int AS views,
       coalesce(sum(m.value) FILTER (WHERE m.metric='calls'), 0)::int AS calls,
       coalesce(sum(m.value) FILTER (WHERE m.metric='websiteClicks'), 0)::int AS website_clicks,
       coalesce(sum(m.value) FILTER (WHERE m.metric='directions'), 0)::int AS directions
     FROM google_daily_metrics m CROSS JOIN bounds b
     WHERE m.business_id=$1
       AND (b.from_day IS NULL OR m.day >= b.from_day) AND (b.to_day IS NULL OR m.day < b.to_day)
     GROUP BY m.day ORDER BY m.day`,
    [businessId, period, now.toISOString()]
  );
  return rows.map(row => ({
    day: row.day, views: row.views, calls: row.calls,
    websiteClicks: row.website_clicks, directions: row.directions
  }));
}

/**
 * Google's profile-level numbers live in their own table and are only shown when the
 * switch is on, the owner still has the paid entitlement and a live connection, and
 * at least one day has been stored. Period days are calendar dates in the business's
 * timezone, so a month boundary does not move with DST or the server's timezone.
 */
async function googleResultsFor(businessId: number, period: ResultsPeriod, now: Date, env: Env): Promise<Results["google"]> {
  if (!googlePerformanceEnabled(env)) return null;
  const row = (await query<GoogleRow>(
    `${GOOGLE_BOUNDS}
     SELECT c.owner_id, count(m.day)::int AS row_count,
       coalesce(sum(m.value) FILTER (WHERE m.metric='views'), 0)::int AS views,
       coalesce(sum(m.value) FILTER (WHERE m.metric='calls'), 0)::int AS calls,
       coalesce(sum(m.value) FILTER (WHERE m.metric='websiteClicks'), 0)::int AS website_clicks,
       coalesce(sum(m.value) FILTER (WHERE m.metric='directions'), 0)::int AS directions,
       max(m.day)::text AS last_day
     FROM google_connections c CROSS JOIN bounds b
     LEFT JOIN google_daily_metrics m ON m.business_id=$1
       AND (b.from_day IS NULL OR m.day >= b.from_day) AND (b.to_day IS NULL OR m.day < b.to_day)
     WHERE c.business_id=$1 AND c.status='active' AND c.encrypted_refresh_token IS NOT NULL
     GROUP BY c.owner_id`,
    [businessId, period, now.toISOString()]
  )).rows[0];
  if (!row || !row.row_count || !row.last_day) return null;
  if (!(await entitlementsFor(row.owner_id)).limits.reviewSync) return null;
  return {
    views: row.views, calls: row.calls, websiteClicks: row.website_clicks,
    directions: row.directions, lastDay: row.last_day,
    daily: await googleDailyFor(businessId, period, now)
  };
}

/**
 * Server-computed, business-scoped results. Ownership is checked by the route; this
 * service is deliberately free of session state so the DB suite can call it directly.
 * `now` is injectable so period boundaries in the business's timezone can be tested.
 */
export async function resultsFor(businessId: number, period: ResultsPeriod, now: Date = new Date(), env: Env = process.env): Promise<Results> {
  if (!Number.isSafeInteger(businessId) || businessId <= 0) throw new Error("Valid businessId is required");
  if (!RESULTS_PERIODS.includes(period)) throw new Error("Invalid results period");
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("Valid now is required");

  // Month boundaries are wall-clock times in the business's timezone. Postgres's
  // `AT TIME ZONE` resolves them back to UTC instants, including DST changes.
  const { rows } = await query<ResultRow>(
    `WITH bounds AS (
       SELECT b.timezone, b.created_at,
         CASE
           WHEN $2 = 'all_time' THEN b.created_at
           WHEN $2 = 'last_month' THEN (date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone)) - interval '1 month') AT TIME ZONE b.timezone
           ELSE date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone)) AT TIME ZONE b.timezone
         END AS from_at,
         CASE
           WHEN $2 = 'last_month' THEN date_trunc('month', ($3::timestamptz AT TIME ZONE b.timezone)) AT TIME ZONE b.timezone
           ELSE $3::timestamptz
         END AS to_at
       FROM businesses b WHERE b.id = $1
     ),
     posted_drafts AS (
       SELECT DISTINCT d.id, d.review_id
       FROM draft_posts d
       CROSS JOIN bounds b
       LEFT JOIN posting_slot_claims c ON c.draft_id = d.id
       WHERE d.business_id = $1 AND d.duplicate_of IS NULL
         AND d.status NOT IN ('archived', 'failed')
         AND ((d.shared_at >= b.from_at AND d.shared_at < b.to_at)
           OR (c.state = 'sent' AND c.sent_at >= b.from_at AND c.sent_at < b.to_at))
     ),
     -- Owner-reported shares and sent claims, as local calendar days. The chart
     -- marks these days; a duplicate claim or an archived/failed post adds none.
     posted_days AS (
       SELECT day FROM (
         SELECT to_char((d.shared_at AT TIME ZONE b.timezone)::date, 'YYYY-MM-DD') AS day
         FROM draft_posts d CROSS JOIN bounds b
         WHERE d.business_id = $1 AND d.duplicate_of IS NULL
           AND d.status NOT IN ('archived', 'failed')
           AND d.shared_at >= b.from_at AND d.shared_at < b.to_at
         UNION
         SELECT to_char((s.sent_at AT TIME ZONE b.timezone)::date, 'YYYY-MM-DD') AS day
         FROM posting_slot_claims s
         JOIN draft_posts d ON d.id = s.draft_id AND d.business_id = $1
           AND d.duplicate_of IS NULL AND d.status NOT IN ('archived', 'failed')
         CROSS JOIN bounds b
         WHERE s.state = 'sent' AND s.sent_at >= b.from_at AND s.sent_at < b.to_at
       ) days WHERE day IS NOT NULL
     ),
     ratings AS (
       SELECT
         count(*) FILTER (WHERE r.reviewed_at < b.from_at)::int AS prior_count,
         count(*) FILTER (WHERE r.reviewed_at < b.to_at)::int AS count,
         (round(avg(r.rating) FILTER (WHERE r.reviewed_at < b.from_at), 1))::float8 AS prior_avg,
         (round(avg(r.rating) FILTER (WHERE r.reviewed_at < b.to_at), 1))::float8 AS avg
       FROM reviews r CROSS JOIN bounds b WHERE r.business_id = $1
     )
     SELECT
       (SELECT coalesce(json_agg(day ORDER BY day), '[]'::json) FROM posted_days) AS posted_days,
       (SELECT count(*)::int FROM draft_posts d CROSS JOIN bounds b
          WHERE d.business_id = $1 AND d.duplicate_of IS NULL
            AND d.created_at >= b.from_at AND d.created_at < b.to_at) AS made,
       (SELECT count(DISTINCT d.id)::int FROM draft_posts d
          JOIN draft_events e ON e.draft_id = d.id CROSS JOIN bounds b
          WHERE d.business_id = $1 AND d.duplicate_of IS NULL AND e.to_status = 'approved'
            AND e.at >= b.from_at AND e.at < b.to_at) AS approved,
       (SELECT count(*)::int FROM posted_drafts) AS posted,
       (SELECT count(DISTINCT p.review_id)::int FROM posted_drafts p WHERE p.review_id IS NOT NULL) AS turned_into_posts,
       (SELECT count(*)::int FROM reviews r CROSS JOIN bounds b
          WHERE r.business_id = $1 AND r.reviewed_at >= b.from_at AND r.reviewed_at < b.to_at) AS new_reviews,
       r.avg AS average,
       CASE WHEN r.prior_count >= ${MIN_TREND_REVIEWS} AND r.count >= ${MIN_TREND_REVIEWS} THEN r.prior_avg END AS starting_average
     FROM bounds b CROSS JOIN ratings r`,
    [businessId, period, now.toISOString()]
  );
  if (!rows.length) throw new Error("Business not found");
  const row = rows[0];
  return {
    period,
    postedDays: row.posted_days ?? [],
    posts: {
      made: row.made,
      approved: row.approved,
      posted: row.posted,
      turnedIntoPosts: row.turned_into_posts
    },
    reviews: {
      new: row.new_reviews,
      average: row.average,
      startingAverage: row.starting_average,
      // An unchanged rating is not a trend: show just the current average.
      trend: row.starting_average !== null && row.average !== null && row.starting_average !== row.average
    },
    google: await googleResultsFor(businessId, period, now, env),
    googleOffered: googlePerformanceEnabled(env),
    empty: !row.made && !row.approved && !row.posted && !row.turned_into_posts && !row.new_reviews && row.average === null
  };
}
