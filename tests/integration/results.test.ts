import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { databaseFixture } from "../support/db-fixture";
import { sessionHash } from "../../lib/auth-adapter";
import { setOwnerPlan } from "../../lib/services/entitlements";
import { resultsFor } from "../../lib/services/results";

// Fixed instants: Toronto is EST (UTC-5) on 2026-11-15, but DST only ends at 02:00
// local on 2026-11-01, so this month starts at 04:00Z, not 05:00Z. Last month starts
// at 2026-10-01T04:00:00Z (EDT). Both boundaries must come from the business timezone.
const NOW = new Date("2026-11-15T12:00:00Z");
const THIS_MONTH_START = "2026-11-01T04:00:00Z";
const ZERO = { made: 0, approved: 0, posted: 0, turnedIntoPosts: 0 };
const GOOGLE_ENV = {
  GOOGLE_PERFORMANCE_SYNC: "1",
  GOOGLE_REVIEW_SYNC: "1",
  GOOGLE_CLIENT_ID: "synthetic-google-client",
  GOOGLE_CLIENT_SECRET: "synthetic-google-secret",
  NEXTAUTH_URL: "http://localhost"
};

async function main() {
  process.env.NEXTAUTH_URL = "http://localhost";
  Object.assign(process.env, GOOGLE_ENV);
  await databaseFixture(async c => {
    await c.query("INSERT INTO auth_users(id,email) VALUES('results-owner','results@example.invalid'),('other-owner','other@example.invalid')");
    await c.query("INSERT INTO auth_sessions VALUES($1,'results-owner',now()+interval '1 hour')", [sessionHash("results-session")]);
    const insertBusiness = async (name: string, timezone: string, created: string) =>
      Number((await c.query("INSERT INTO businesses(name,timezone,owner_id,created_at) VALUES($1,$2,'results-owner',$3) RETURNING id", [name, timezone, created])).rows[0].id);
    const a = await insertBusiness("Synthetic results café", "America/Toronto", "2026-01-01T00:00:00Z");
    const tokyo = await insertBusiness("Synthetic Tokyo café", "Asia/Tokyo", "2026-01-01T00:00:00Z");
    const ratingLight = await insertBusiness("Synthetic light ratings", "America/Toronto", "2026-01-01T00:00:00Z");
    const ratingFull = await insertBusiness("Synthetic full ratings", "America/Toronto", "2026-01-01T00:00:00Z");
    const ratingFlat = await insertBusiness("Synthetic flat ratings", "America/Toronto", "2026-01-01T00:00:00Z");
    const young = await insertBusiness("Synthetic new café", "America/Toronto", "2026-11-10T00:00:00Z");
    const empty = await insertBusiness("Synthetic empty café", "America/Toronto", "2026-11-01T00:00:00Z");
    const foreign = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic other owner','UTC','other-owner') RETURNING id")).rows[0].id);

    // Google's own numbers (#323): stored per calendar day, only shown for a paid
    // owner with an active connection. The service is called with an explicit env
    // here; the route below reads process.env, set at the start of this suite.
    await setOwnerPlan("results-owner", "pro", { reason: "Synthetic results plan" });
    const connectGoogle = (business: number, owner: string) =>
      c.query("INSERT INTO google_connections(business_id,owner_id,location_name,encrypted_refresh_token,status) VALUES($1,$2,'accounts/1/locations/1','synthetic-token','active')", [business, owner]);
    const metric = (business: number, day: string, name: string, value: number) =>
      c.query("INSERT INTO google_daily_metrics(business_id,day,metric,value) VALUES($1,$2,$3,$4)", [business, day, name, value]);
    await connectGoogle(a, "results-owner");
    await metric(a, "2026-11-01", "views", 10);
    await metric(a, "2026-11-14", "views", 20);
    await metric(a, "2026-11-15", "views", 5); // today's local day is still in this month
    await metric(a, "2026-11-02", "calls", 7);
    await metric(a, "2026-10-31", "calls", 3); // last month
    await metric(a, "2026-11-05", "websiteClicks", 11);
    await metric(a, "2026-10-15", "directions", 4); // all time only
    await metric(a, "2025-12-01", "directions", 100); // before the business existed: counts in all time (Google history), never in a month

    const review = async (business: number, id: string, rating: number, at: string) =>
      Number((await c.query("INSERT INTO reviews(business_id,source,source_review_id,rating,text,reviewed_at) VALUES($1,'manual',$2,$3,'Synthetic review text',$4) RETURNING id", [business, id, rating, at])).rows[0].id);
    const draft = async (business: number, reviewId: number | null, at: string, status: string, opts: { sharedAt?: string; duplicateOf?: number } = {}) =>
      Number((await c.query("INSERT INTO draft_posts(business_id,review_id,quote_text,caption_text,status,created_at,shared_at,duplicate_of) VALUES($1,$2,'Synthetic quote','Synthetic caption',$3,$4,$5,$6) RETURNING id", [business, reviewId, status, at, opts.sharedAt ?? null, opts.duplicateOf ?? null])).rows[0].id);
    const event = (draftId: number, to: string, at: string, from = "draft") =>
      c.query("INSERT INTO draft_events(draft_id,actor_id,action,reason,from_status,to_status,at) VALUES($1,'results-owner','status','synthetic',$2,$3,$4)", [draftId, from, to, at]);
    const claim = (business: number, draftId: number, at: string, state: string, sentAt: string | null) =>
      c.query("INSERT INTO posting_slot_claims(business_id,instant,draft_id,state,sent_at) VALUES($1,$2,$3,$4,$5)", [business, at, draftId, state, sentAt]);

    // A brand-new business has a plain empty state, in every period.
    for (const period of ["this_month", "last_month", "all_time"] as const) {
      const none = await resultsFor(empty, period, NOW);
      assert.deepEqual(none.posts, ZERO, `empty ${period} posts`);
      assert.equal(none.reviews.new, 0);
      assert.equal(none.reviews.average, null);
      assert.equal(none.reviews.startingAverage, null);
      assert.equal(none.reviews.trend, false);
      assert.equal(none.empty, true);
      assert.equal(none.google, null, "no Google connection means no Google row");
      assert.deepEqual(none.postedDays, [], "no posts means no posting days");
    }

    // Boundary minutes in the business timezone (not UTC), and the exclusive end.
    // Each draft gets its own review: draft_review_once forbids two canonical drafts
    // quoting the same review.
    const prevReview = await review(a, "synthetic-a-01", 4, "2026-10-20T12:00:00Z");
    const startReview = await review(a, "synthetic-a-02", 5, "2026-11-05T12:00:00Z");
    const endReview = await review(a, "synthetic-a-03", 5, "2026-11-14T12:00:00Z");
    const postedReview = await review(a, "synthetic-a-04", 5, "2026-11-06T12:00:00Z");
    const publishedExtraReview = await review(a, "synthetic-a-05", 3, "2026-10-26T12:00:00Z");
    const publishedReview = await review(a, "synthetic-a-06", 3, "2026-10-25T12:00:00Z");
    const claimSentReview = await review(a, "synthetic-a-07", 4, "2026-10-24T12:00:00Z");
    const lastPostedReview = await review(a, "synthetic-a-08", 4, "2026-10-15T12:00:00Z");
    const archivedReview = await review(a, "synthetic-a-09", 5, "2026-11-07T12:00:00Z");
    const failedReview = await review(a, "synthetic-a-10", 4, "2026-11-08T12:00:00Z");
    const deletedReview = await review(a, "synthetic-a-11", 5, "2026-11-09T12:00:00Z");
    const scheduledReview = await review(a, "synthetic-a-12", 5, "2026-11-10T12:00:00Z");
    const approvedTwiceReview = await review(a, "synthetic-a-13", 5, "2026-11-04T12:00:00Z");
    const approvedLastReview = await review(a, "synthetic-a-14", 4, "2026-10-04T12:00:00Z");
    const removedReview = await review(a, "synthetic-a-15", 5, "2026-11-09T12:00:00Z");

    await draft(a, prevReview, "2026-11-01T03:59:59Z", "draft"); // last month in Toronto (DST ends at 02:00)
    const start = await draft(a, startReview, THIS_MONTH_START, "draft"); // first instant of this month
    await draft(a, endReview, NOW.toISOString(), "draft"); // exclusive end
    await draft(a, null, "2026-11-06T12:00:00Z", "draft", { duplicateOf: start }); // not a made post

    const shared = await draft(a, postedReview, "2026-11-05T12:00:00Z", "shared", { sharedAt: "2026-11-10T12:00:00Z" });
    await event(shared, "approved", "2026-11-06T12:00:00Z");
    await draft(a, publishedExtraReview, "2026-10-20T10:00:00Z", "published"); // never sent
    await claim(a, shared, "2026-11-10T12:00:00Z", "submitted", null); // a claim without sent_at is not a second post
    const published = await draft(a, publishedReview, "2026-10-21T10:00:00Z", "published");
    await claim(a, published, "2026-11-12T12:00:00Z", "sent", "2026-11-12T12:00:00Z");
    const claimSent = await draft(a, claimSentReview, "2026-10-22T10:00:00Z", "published");
    await claim(a, claimSent, "2026-10-20T12:00:00Z", "sent", "2026-10-20T12:00:00Z");
    const claimError = await draft(a, scheduledReview, "2026-11-02T10:00:00Z", "scheduled");
    await claim(a, claimError, "2026-11-13T12:00:00Z", "error", null);

    await draft(a, lastPostedReview, "2026-10-05T12:00:00Z", "shared", { sharedAt: "2026-10-15T12:00:00Z" });
    await draft(a, archivedReview, "2026-11-02T12:00:00Z", "archived", { sharedAt: "2026-11-11T12:00:00Z" });
    await draft(a, failedReview, "2026-11-03T12:00:00Z", "failed", { sharedAt: "2026-11-12T12:00:00Z" });
    await draft(a, null, "2026-11-04T12:00:00Z", "shared", { sharedAt: "2026-11-13T12:00:00Z" }); // no review to count
    const goneReview = await draft(a, deletedReview, "2026-11-04T13:00:00Z", "shared", { sharedAt: "2026-11-14T12:00:00Z" });
    await c.query("DELETE FROM reviews WHERE id=$1", [deletedReview]); // draft keeps a post, loses its review
    assert.equal((await c.query("SELECT review_id FROM draft_posts WHERE id=$1", [goneReview])).rows[0].review_id, null);

    // Repeated approval events count once; an approval last month stays there.
    const approvedTwice = await draft(a, approvedTwiceReview, "2026-11-04T12:00:00Z", "draft");
    await event(approvedTwice, "approved", "2026-11-05T12:00:00Z");
    await event(approvedTwice, "draft", "2026-11-06T12:00:00Z", "approved");
    await event(approvedTwice, "approved", "2026-11-07T12:00:00Z");
    const approvedLast = await draft(a, approvedLastReview, "2026-10-04T12:00:00Z", "draft");
    await event(approvedLast, "approved", "2026-10-15T12:00:00Z");
    const removed = await draft(a, removedReview, "2026-11-09T12:00:00Z", "draft");
    await event(removed, "approved", "2026-11-10T12:00:00Z");
    await c.query("DELETE FROM draft_posts WHERE id=$1", [removed]); // its events are gone too

    const thisMonth = await resultsFor(a, "this_month", NOW);
    assert.deepEqual(thisMonth.posts, { made: 8, approved: 2, posted: 4, turnedIntoPosts: 2 }, "this month counts each draft once");
    // made: start, shared, claim-error, archived, failed, two shares without a
    // review, approvedTwice. The draft at the exact end and the duplicate are out.
    assert.equal(thisMonth.reviews.new, 8, "reviews in the period by reviewed_at");
    assert.equal(thisMonth.empty, false);

    const lastMonth = await resultsFor(a, "last_month", NOW);
    assert.deepEqual(lastMonth.posts, { made: 6, approved: 1, posted: 2, turnedIntoPosts: 2 }, "last month uses its own boundaries");
    assert.equal(lastMonth.reviews.new, 6);

    const allTime = await resultsFor(a, "all_time", NOW);
    assert.deepEqual(allTime.posts, { made: 14, approved: 3, posted: 6, turnedIntoPosts: 4 }, "all time adds both months");
    assert.equal(allTime.posts.made, thisMonth.posts.made + lastMonth.posts.made);
    assert.equal(allTime.posts.posted, thisMonth.posts.posted + lastMonth.posts.posted);
    assert.equal(allTime.reviews.new, 14);

    // Google's own numbers are summed from stored calendar days in the business
    // timezone; the exclusive end is a future day that must not count.
    const thisGoogle = await resultsFor(a, "this_month", NOW, GOOGLE_ENV);
    assert.deepEqual(thisGoogle.google && { ...thisGoogle.google, daily: undefined },
      { views: 35, calls: 7, websiteClicks: 11, directions: 0, lastDay: "2026-11-15", daily: undefined });
    // The chart reads one row per stored day, with every metric present (zeros where
    // Google has no value), never an interpolated or invented figure.
    assert.deepEqual(thisGoogle.google?.daily, [
      { day: "2026-11-01", views: 10, calls: 0, websiteClicks: 0, directions: 0 },
      { day: "2026-11-02", views: 0, calls: 7, websiteClicks: 0, directions: 0 },
      { day: "2026-11-05", views: 0, calls: 0, websiteClicks: 11, directions: 0 },
      { day: "2026-11-14", views: 20, calls: 0, websiteClicks: 0, directions: 0 },
      { day: "2026-11-15", views: 5, calls: 0, websiteClicks: 0, directions: 0 }
    ]);
    // Post-published days are local calendar days from shares and sent claims;
    // archived/failed posts and unsent claims add none.
    assert.deepEqual(thisGoogle.postedDays, ["2026-11-10", "2026-11-12", "2026-11-13", "2026-11-14"]);

    const lastGoogle = await resultsFor(a, "last_month", NOW, GOOGLE_ENV);
    assert.deepEqual(lastGoogle.google && { ...lastGoogle.google, daily: undefined },
      { views: 0, calls: 3, websiteClicks: 0, directions: 4, lastDay: "2026-10-31", daily: undefined });
    assert.deepEqual(lastGoogle.google?.daily, [
      { day: "2026-10-15", views: 0, calls: 0, websiteClicks: 0, directions: 4 },
      { day: "2026-10-31", views: 0, calls: 3, websiteClicks: 0, directions: 0 }
    ]);
    assert.deepEqual(lastGoogle.postedDays, ["2026-10-15", "2026-10-20"]);

    // All time is Google's stored history, including the 90-day backfill from before the business joined.
    const allGoogle = await resultsFor(a, "all_time", NOW, GOOGLE_ENV);
    assert.deepEqual(allGoogle.google && { ...allGoogle.google, daily: undefined },
      { views: 35, calls: 10, websiteClicks: 11, directions: 104, lastDay: "2026-11-15", daily: undefined });
    assert.equal(allGoogle.google?.daily.length, 8);
    assert.equal(allGoogle.google?.daily[0].day, "2025-12-01");
    assert.deepEqual(allGoogle.postedDays, [
      "2026-10-15", "2026-10-20", "2026-11-10", "2026-11-12", "2026-11-13", "2026-11-14"
    ]);
    assert.equal((await resultsFor(a, "this_month", NOW, { ...GOOGLE_ENV, GOOGLE_PERFORMANCE_SYNC: undefined })).google, null, "separate switch off");
    assert.equal((await resultsFor(a, "this_month", NOW, { ...GOOGLE_ENV, GOOGLE_PERFORMANCE_SYNC: undefined })).googleOffered, false, "no Google invitation while the switch is off");
    assert.equal((await resultsFor(a, "this_month", NOW, GOOGLE_ENV)).googleOffered, true, "invitation offered when the switch is on");
    assert.equal((await resultsFor(a, "this_month", NOW, { ...GOOGLE_ENV, GOOGLE_REVIEW_SYNC: undefined })).google, null, "review flag off too");
    assert.equal((await resultsFor(tokyo, "this_month", NOW, GOOGLE_ENV)).google, null, "no active connection");
    await connectGoogle(ratingFull, "results-owner");
    assert.equal((await resultsFor(ratingFull, "this_month", NOW, GOOGLE_ENV)).google, null, "no stored days");
    await connectGoogle(foreign, "other-owner");
    await metric(foreign, "2026-11-05", "views", 9);
    assert.equal((await resultsFor(foreign, "this_month", NOW, GOOGLE_ENV)).google, null, "free plan");
    await setOwnerPlan("other-owner", "pro", {
      expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000), reason: "Synthetic lapsed plan"
    });
    assert.equal((await resultsFor(foreign, "this_month", NOW, GOOGLE_ENV)).google, null, "lapsed plan");
    await setOwnerPlan("other-owner", "pro", { reason: "Synthetic renewal" });
    const foreignGoogle = (await resultsFor(foreign, "this_month", NOW, GOOGLE_ENV)).google;
    assert.deepEqual(foreignGoogle && { ...foreignGoogle, daily: undefined },
      { views: 9, calls: 0, websiteClicks: 0, directions: 0, lastDay: "2026-11-05", daily: undefined });
    assert.deepEqual(foreignGoogle?.daily, [{ day: "2026-11-05", views: 9, calls: 0, websiteClicks: 0, directions: 0 }]);

    // A Tokyo business counts the same instants in different months.
    const tokyoReview = await review(tokyo, "synthetic-tokyo-1", 5, "2026-10-31T15:00:00Z"); // Nov 1, 00:00 JST
    await draft(tokyo, tokyoReview, "2026-10-31T16:00:00Z", "draft"); // Nov 1, 01:00 JST
    const tokyoThis = await resultsFor(tokyo, "this_month", NOW);
    const tokyoLast = await resultsFor(tokyo, "last_month", NOW);
    assert.deepEqual(tokyoThis.posts, { made: 1, approved: 0, posted: 0, turnedIntoPosts: 0 });
    assert.equal(tokyoThis.reviews.new, 1);
    assert.deepEqual(tokyoLast.posts, ZERO);
    assert.equal(tokyoLast.reviews.new, 0);
    await connectGoogle(tokyo, "results-owner");
    await metric(tokyo, "2026-11-01", "views", 12); // a Google day is already a local calendar date
    assert.deepEqual((await resultsFor(tokyo, "this_month", NOW, GOOGLE_ENV)).google,
      { views: 12, calls: 0, websiteClicks: 0, directions: 0, lastDay: "2026-11-01",
        daily: [{ day: "2026-11-01", views: 12, calls: 0, websiteClicks: 0, directions: 0 }] });
    assert.equal((await resultsFor(tokyo, "last_month", NOW, GOOGLE_ENV)).google, null, "Google days use the business timezone too");

    // All time begins at business creation, not before it.
    const youngReview = await review(young, "synthetic-young-1", 5, "2026-11-09T12:00:00Z");
    const youngLaterReview = await review(young, "synthetic-young-2", 5, "2026-11-11T12:00:00Z");
    await draft(young, youngReview, "2026-11-09T12:00:00Z", "draft");
    await draft(young, youngLaterReview, "2026-11-11T12:00:00Z", "draft");
    const youngAll = await resultsFor(young, "all_time", NOW);
    assert.equal(youngAll.posts.made, 1, "the draft made before the business existed is not counted");
    assert.equal(youngAll.reviews.new, 1, "the review dated before creation is not a new review");

    // Rating trend: only show from -> to when both sides have at least three reviews.
    await review(ratingLight, "synthetic-light-1", 4, "2026-10-05T12:00:00Z");
    await review(ratingLight, "synthetic-light-2", 5, "2026-10-15T12:00:00Z");
    await review(ratingLight, "synthetic-light-3", 5, "2026-11-05T12:00:00Z");
    await review(ratingLight, "synthetic-light-4", 3, "2026-11-06T12:00:00Z");
    await review(ratingLight, "synthetic-light-5", 5, "2026-11-07T12:00:00Z");
    const light = await resultsFor(ratingLight, "this_month", NOW);
    assert.equal(light.reviews.new, 3);
    assert.equal(light.reviews.average, 4.4, "current average is (4+5+5+3+5)/5");
    assert.equal(light.reviews.startingAverage, null, "two reviews before the period are not enough for a trend");
    assert.equal(light.reviews.trend, false);

    for (const [i, rating] of [4, 4, 4].entries()) await review(ratingFull, `synthetic-full-prior-${i}`, rating, `2026-10-0${i + 5}T12:00:00Z`);
    for (const [i, rating] of [5, 5, 5].entries()) await review(ratingFull, `synthetic-full-new-${i}`, rating, `2026-11-0${i + 5}T12:00:00Z`);
    const full = await resultsFor(ratingFull, "this_month", NOW);
    assert.equal(full.reviews.new, 3);
    assert.equal(full.reviews.average, 4.5);
    assert.equal(full.reviews.startingAverage, 4);
    assert.equal(full.reviews.trend, true);

    // An unchanged rating is not a trend ("4.0 → 4.0" reads like a glitch).
    for (const [i, rating] of [4, 4, 4].entries()) await review(ratingFlat, `synthetic-flat-prior-${i}`, rating, `2026-10-0${i + 5}T12:00:00Z`);
    for (const [i, rating] of [4, 4, 4].entries()) await review(ratingFlat, `synthetic-flat-new-${i}`, rating, `2026-11-0${i + 5}T12:00:00Z`);
    const flat = await resultsFor(ratingFlat, "this_month", NOW);
    assert.equal(flat.reviews.startingAverage, 4);
    assert.equal(flat.reviews.average, 4);
    assert.equal(flat.reviews.trend, false);

    // The read-only route is business-scoped: a different owner's business is refused.
    const handler = require("../../app/api/results/route").GET;
    const request = (path: string, cookie?: string) => new NextRequest(`http://localhost${path}`, cookie ? { headers: { cookie } } : {});
    const cookie = "next-auth.session-token=results-session";
    assert.equal((await handler(request(`/api/results?businessId=${a}&period=this_month`))).status, 401, "anonymous call refused");
    assert.equal((await handler(request(`/api/results?businessId=${foreign}&period=this_month`, cookie))).status, 404, "other owner's business refused");
    assert.equal((await handler(request("/api/results?businessId=nope", cookie))).status, 400);
    assert.equal((await handler(request(`/api/results?businessId=${a}&period=bogus`, cookie))).status, 400);
    const own = await handler(request(`/api/results?businessId=${a}&period=last_month`, cookie));
    assert.equal(own.status, 200);
    assert.equal(own.headers.get("cache-control"), "private, no-store");
    const body = await own.json();
    assert.equal(body.period, "last_month");
    // The route reads the real clock (it takes no `now`), so the fixed NOW above
    // cannot be its expected value: run the same period against today as well.
    // Fixed instants still pin the service's month boundaries further up.
    const lastMonthToday = await resultsFor(a, "last_month");
    assert.deepEqual(body.posts, lastMonthToday.posts, "the route returns the service's numbers");
    assert.deepEqual(body.google, lastMonthToday.google, "the route returns the Google block and its daily series");
    assert.deepEqual(body.postedDays, lastMonthToday.postedDays, "the route returns the post-published days too");
    await assert.rejects(resultsFor(999999, "this_month", NOW), /Business not found/);
    await assert.rejects(resultsFor(a, "bogus" as "this_month", NOW), /Invalid results period/);
  });
  console.log("results counts, timezone boundaries, ownership and route tests passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
