import assert from "node:assert/strict";
import {
  GOOGLE_BUSINESS_SCOPE,
  GOOGLE_LOCAL_POST_MAX_SUMMARY,
  GOOGLE_PERFORMANCE_DAILY_METRICS,
  GOOGLE_PERFORMANCE_MAX_RANGE_DAYS,
  GOOGLE_PERFORMANCE_METRICS,
  GoogleApiError,
  googleAuthorizeUrl,
  googleBusinessClient,
  googleBusinessConfig,
  type GoogleBusinessConfig
} from "../../lib/integrations/googleBusiness";

const CONFIG: GoogleBusinessConfig = {
  clientId: "synthetic-client-id",
  clientSecret: "synthetic-client-secret",
  redirectUri: "https://dev.example.invalid/api/google/callback"
};
/** Synthetic values that must never appear in a thrown error message. */
const SECRETS = [
  "synthetic-client-secret", "synthetic-code", "synthetic-access-token",
  "synthetic-refresh-token", "provider said synthetic-secret"
];
const errors: Error[] = [];

function refusal(error: unknown): GoogleApiError {
  assert.ok(error instanceof GoogleApiError, `expected GoogleApiError, got ${String(error)}`);
  errors.push(error);
  return error;
}

type Call = {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  signal: boolean;
};
type Reply = { status?: number; body?: unknown; headers?: Record<string, string>; fail?: boolean };

/** A fetch that records the exact request and answers with canned JSON; never a network call. */
function fakeFetch(reply: (call: Call, index: number) => Reply) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[key.toLowerCase()] = String(value);
    }
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
      signal: Boolean(init?.signal)
    };
    calls.push(call);
    const answer = reply(call, calls.length - 1);
    if (answer.fail) throw new Error("synthetic transport failure: synthetic-refresh-token");
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: answer.headers ?? {}
    });
  };
  return { fetchImpl, calls };
}

function form(call: Call): URLSearchParams {
  assert.equal(call.method, "POST");
  assert.equal(call.headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(call.signal, true, "every call has an abort signal");
  return new URLSearchParams(call.body ?? "");
}

function endpoint(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

const REVIEW = (id: string, extra: Record<string, unknown> = {}) => ({
  reviewId: id,
  starRating: "FIVE",
  comment: "Synthetic kind words",
  reviewer: { displayName: "Example Reviewer" },
  createTime: "2026-10-01T00:00:00Z",
  updateTime: "2026-10-02T00:00:00Z",
  ...extra
});

async function main() {
  // Config is read at request time and fails closed on every missing piece.
  assert.equal(googleBusinessConfig({}), null);
  assert.equal(googleBusinessConfig({ GOOGLE_CLIENT_ID: "x" }), null);
  assert.equal(googleBusinessConfig({ GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "  " }), null);
  assert.equal(googleBusinessConfig({ GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "s" }), null);
  assert.deepEqual(
    googleBusinessConfig({ GOOGLE_CLIENT_ID: " x ", GOOGLE_CLIENT_SECRET: " s ", NEXTAUTH_URL: "https://dev.example.invalid///" }),
    { clientId: "x", clientSecret: "s", redirectUri: "https://dev.example.invalid/api/google/callback" }
  );
  assert.deepEqual(
    googleBusinessConfig({
      GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "s", NEXTAUTH_URL: "https://dev.example.invalid",
      GOOGLE_BUSINESS_REDIRECT_URI: "https://override.example.invalid/callback"
    }),
    { clientId: "x", clientSecret: "s", redirectUri: "https://override.example.invalid/callback" }
  );

  // The consent dialog asks for offline management consent, never implicit grant.
  const auth = new URL(googleAuthorizeUrl(CONFIG, "synthetic-state"));
  assert.equal(endpoint(auth), "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(Object.fromEntries(auth.searchParams.entries()), {
    client_id: "synthetic-client-id",
    redirect_uri: CONFIG.redirectUri,
    response_type: "code",
    scope: GOOGLE_BUSINESS_SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state: "synthetic-state"
  });

  // Code exchange: form-encoded, both tokens and the granted scope checked.
  const exchanged = fakeFetch(() => ({
    body: {
      access_token: "synthetic-access-token", refresh_token: "synthetic-refresh-token",
      scope: `openid ${GOOGLE_BUSINESS_SCOPE}`, token_type: "Bearer"
    }
  }));
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: exchanged.fetchImpl }).exchangeCode("synthetic-code"),
    { refreshToken: "synthetic-refresh-token", accessToken: "synthetic-access-token", scope: `openid ${GOOGLE_BUSINESS_SCOPE}` }
  );
  assert.equal(exchanged.calls.length, 1);
  assert.equal(endpoint(exchanged.calls[0].url), "https://oauth2.googleapis.com/token");
  assert.equal(exchanged.calls[0].headers.accept, "application/json");
  assert.deepEqual(Object.fromEntries(form(exchanged.calls[0]).entries()), {
    grant_type: "authorization_code",
    code: "synthetic-code",
    client_id: "synthetic-client-id",
    client_secret: "synthetic-client-secret",
    redirect_uri: CONFIG.redirectUri
  });

  const noRefresh = fakeFetch(() => ({ body: { access_token: "synthetic-access-token", scope: GOOGLE_BUSINESS_SCOPE } }));
  assert.equal(
    refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: noRefresh.fetchImpl })
      .exchangeCode("synthetic-code").then(() => null, e => e)).code,
    "missing_refresh_token"
  );
  const noScope = fakeFetch(() => ({ body: { access_token: "synthetic-access-token", refresh_token: "synthetic-refresh-token", scope: "openid email" } }));
  assert.equal(
    refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: noScope.fetchImpl })
      .exchangeCode("synthetic-code").then(() => null, e => e)).code,
    "missing_scope"
  );

  // Refresh: the exact invalid_grant code is what marks a connection revoked.
  const refreshed = fakeFetch(() => ({ body: { access_token: "synthetic-access-token-2" } }));
  assert.equal(
    await googleBusinessClient({ config: CONFIG, fetchImpl: refreshed.fetchImpl }).refreshAccessToken("synthetic-refresh-token"),
    "synthetic-access-token-2"
  );
  assert.deepEqual(Object.fromEntries(form(refreshed.calls[0]).entries()), {
    grant_type: "refresh_token",
    refresh_token: "synthetic-refresh-token",
    client_id: "synthetic-client-id",
    client_secret: "synthetic-client-secret"
  });
  const expired = fakeFetch(() => ({ status: 400, body: { error: "invalid_grant", error_description: "provider said synthetic-secret" } }));
  const invalid = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: expired.fetchImpl })
    .refreshAccessToken("synthetic-refresh-token").then(() => null, e => e));
  assert.deepEqual([invalid.status, invalid.code, invalid.retryAfterMs], [400, "invalid_grant", 0]);

  // Reviews: enum mapping, anonymous reviewer, missing comment, pageToken passthrough.
  const listed = fakeFetch(call => call.url.searchParams.get("pageToken")
    ? { body: { reviews: [REVIEW("r3", { starRating: "ONE" })] } }
    : {
      body: {
        reviews: [
          REVIEW("r1"),
          REVIEW("r2", { starRating: "TWO", comment: "", reviewer: { displayName: "Hidden", isAnonymous: true } }),
          REVIEW("r3", { starRating: "FOUR", reviewer: { displayName: "Example Two" } }),
          REVIEW("r4", { starRating: "SOMETHING" }),
          REVIEW("r5", { starRating: "THREE", comment: undefined })
        ],
        nextPageToken: "next-synthetic"
      }
    });
  const reviewClient = googleBusinessClient({ config: CONFIG, fetchImpl: listed.fetchImpl });
  const location = "accounts/aa/locations/l1";
  const first = await reviewClient.listReviews("synthetic-access-token", location);
  assert.deepEqual(first.reviews, [
    { reviewId: "r1", rating: 5, comment: "Synthetic kind words", reviewerName: "Example Reviewer", createTime: "2026-10-01T00:00:00Z", updateTime: "2026-10-02T00:00:00Z" },
    { reviewId: "r2", rating: 2, comment: "", reviewerName: null, createTime: "2026-10-01T00:00:00Z", updateTime: "2026-10-02T00:00:00Z" },
    { reviewId: "r3", rating: 4, comment: "Synthetic kind words", reviewerName: "Example Two", createTime: "2026-10-01T00:00:00Z", updateTime: "2026-10-02T00:00:00Z" },
    { reviewId: "r4", rating: 0, comment: "Synthetic kind words", reviewerName: "Example Reviewer", createTime: "2026-10-01T00:00:00Z", updateTime: "2026-10-02T00:00:00Z" },
    { reviewId: "r5", rating: 3, comment: "", reviewerName: "Example Reviewer", createTime: "2026-10-01T00:00:00Z", updateTime: "2026-10-02T00:00:00Z" }
  ]);
  assert.equal(first.nextPageToken, "next-synthetic");
  const second = await reviewClient.listReviews("synthetic-access-token", location, "next-synthetic");
  assert.deepEqual(second.reviews.map(r => [r.reviewId, r.rating]), [["r3", 1]]);
  assert.equal(second.nextPageToken, undefined);
  assert.equal(listed.calls.length, 2);
  for (const call of listed.calls) {
    assert.equal(call.method, "GET");
    assert.equal(endpoint(call.url), `https://mybusiness.googleapis.com/v4/${location}/reviews`);
    assert.equal(call.url.searchParams.get("pageSize"), "50");
    assert.equal(call.headers.authorization, "Bearer synthetic-access-token");
    assert.equal(call.headers.accept, "application/json");
    assert.equal(call.signal, true);
  }
  assert.equal(listed.calls[0].url.searchParams.get("pageToken"), null);
  assert.equal(listed.calls[1].url.searchParams.get("pageToken"), "next-synthetic");

  const badLocation = fakeFetch(() => ({ body: { reviews: [] } }));
  const bad = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: badLocation.fetchImpl })
    .listReviews("synthetic-access-token", "locations/l1").then(() => null, e => e));
  assert.equal(bad.code, "bad_location");
  assert.equal(badLocation.calls.length, 0, "an invalid location is rejected before any fetch");

  // Throttling and server failures keep only a short code and a parsed delay.
  const limited = fakeFetch(() => ({ status: 429, headers: { "retry-after": "2" }, body: { error: { message: "provider said synthetic-secret" } } }));
  const throttled = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: limited.fetchImpl })
    .listReviews("synthetic-access-token", location).then(() => null, e => e));
  assert.deepEqual([throttled.status, throttled.code, throttled.retryAfterMs], [429, "google_http_429", 2000]);
  const unavailable = fakeFetch(() => ({ status: 503, headers: { "retry-after": "7" }, body: {} }));
  const service = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: unavailable.fetchImpl })
    .listReviews("synthetic-access-token", location).then(() => null, e => e));
  assert.deepEqual([service.status, service.code, service.retryAfterMs], [503, "google_http_503", 7000]);
  const broken = fakeFetch(() => ({ status: 500, body: { error: { message: "provider said synthetic-secret" } } }));
  const server = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: broken.fetchImpl })
    .listReviews("synthetic-access-token", location).then(() => null, e => e));
  assert.deepEqual([server.status, server.code, server.retryAfterMs], [500, "google_http_500", 0]);
  const offline = fakeFetch(() => ({ fail: true }));
  const network = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: offline.fetchImpl })
    .refreshAccessToken("synthetic-refresh-token").then(() => null, e => e));
  assert.deepEqual([network.status, network.code], [0, "network"]);
  // Google omits empty lists: a location with no reviews and an owner with no accounts are not errors.
  const empty = fakeFetch(() => ({ body: {} }));
  assert.deepEqual(await googleBusinessClient({ config: CONFIG, fetchImpl: empty.fetchImpl })
    .listReviews("synthetic-access-token", location), { reviews: [] });
  assert.deepEqual(await googleBusinessClient({ config: CONFIG, fetchImpl: empty.fetchImpl })
    .listLocations("synthetic-access-token"), []);
  const malformed = fakeFetch(() => ({ body: { reviews: "not-a-list" } }));
  const shape = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: malformed.fetchImpl })
    .listReviews("synthetic-access-token", location).then(() => null, e => e));
  assert.equal(shape.code, "bad_response");

  // Accounts, then locations per account: combine names, join addresses, bound pages.
  const account = (id: string) => ({ name: `accounts/${id}` });
  const place = (id: string, title: string, storefrontAddress?: unknown) => ({ name: `locations/${id}`, title, storefrontAddress });
  const places = fakeFetch(call => {
    const token = call.url.searchParams.get("pageToken");
    if (endpoint(call.url) === "https://mybusinessaccountmanagement.googleapis.com/v1/accounts") {
      return token
        ? { body: { accounts: [account("cc")] } }
        : { body: { accounts: [account("aa"), account("bb")], nextPageToken: "accounts-2" } };
    }
    const accountId = call.url.pathname.split("/v1/")[1].split("/locations")[0].slice("accounts/".length);
    if (accountId === "aa" && !token) {
      return {
        body: {
          locations: [
            place("l1", "One", { addressLines: ["123 Example St", "Suite 4"], locality: "Toronto", administrativeArea: "ON" }),
            place("l2", "Two")
          ],
          nextPageToken: "locations-2"
        }
      };
    }
    if (accountId === "aa") {
      return { body: { locations: [place("l3", "Three", { addressLines: ["9 Other Rd"], locality: "Montreal", administrativeArea: "QC" })] } };
    }
    return { body: { locations: [place(`l-${accountId}`, `Title ${accountId}`, { locality: "Vancouver", administrativeArea: "BC" })] } };
  });
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: places.fetchImpl }).listLocations("synthetic-access-token"),
    [
      { name: "accounts/aa/locations/l1", title: "One", address: "123 Example St, Suite 4, Toronto, ON" },
      { name: "accounts/aa/locations/l2", title: "Two", address: null },
      { name: "accounts/aa/locations/l3", title: "Three", address: "9 Other Rd, Montreal, QC" },
      { name: "accounts/bb/locations/l-bb", title: "Title bb", address: "Vancouver, BC" },
      { name: "accounts/cc/locations/l-cc", title: "Title cc", address: "Vancouver, BC" }
    ]
  );
  assert.equal(places.calls.length, 6, "2 account pages and 4 location pages");
  assert.deepEqual(
    places.calls.map(call => `${endpoint(call.url)}?${call.url.searchParams.toString()}`),
    [
      "https://mybusinessaccountmanagement.googleapis.com/v1/accounts?",
      "https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageToken=accounts-2",
      "https://mybusinessbusinessinformation.googleapis.com/v1/accounts/aa/locations?readMask=name%2Ctitle%2CstorefrontAddress&pageSize=100",
      "https://mybusinessbusinessinformation.googleapis.com/v1/accounts/aa/locations?readMask=name%2Ctitle%2CstorefrontAddress&pageSize=100&pageToken=locations-2",
      "https://mybusinessbusinessinformation.googleapis.com/v1/accounts/bb/locations?readMask=name%2Ctitle%2CstorefrontAddress&pageSize=100",
      "https://mybusinessbusinessinformation.googleapis.com/v1/accounts/cc/locations?readMask=name%2Ctitle%2CstorefrontAddress&pageSize=100"
    ]
  );
  for (const call of places.calls) {
    assert.equal(call.method, "GET");
    assert.equal(call.headers.authorization, "Bearer synthetic-access-token");
  }
  const looping = fakeFetch(() => ({ body: { accounts: [], nextPageToken: "same-token" } }));
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: looping.fetchImpl }).listLocations("synthetic-access-token"),
    []
  );
  assert.equal(looping.calls.length, 10, "a bad nextPageToken cannot loop forever");

  // Revoke posts the refresh token as a form field and accepts an empty response.
  const revoked = fakeFetch(() => ({}));
  await googleBusinessClient({ config: CONFIG, fetchImpl: revoked.fetchImpl }).revoke("synthetic-refresh-token");
  assert.equal(revoked.calls.length, 1);
  assert.equal(endpoint(revoked.calls[0].url), "https://oauth2.googleapis.com/revoke");
  assert.deepEqual(Object.fromEntries(form(revoked.calls[0]).entries()), { token: "synthetic-refresh-token" });

  // #312 local posts: offline client only, no route or worker calls it yet.
  const postLocation = "accounts/aa/locations/l1";
  const postName = `${postLocation}/localPosts/p1`;
  const imageUrl = "https://cdn.example.invalid/draft-card.png";
  const created = fakeFetch(() => ({
    body: {
      name: postName, state: "PROCESSING", searchUrl: "https://search.example.invalid/post",
      createTime: "2026-11-29T00:00:00Z"
    }
  }));
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: created.fetchImpl })
      .createLocalPost("synthetic-access-token", postLocation, { summary: "Synthetic update", imageUrl }),
    { name: postName, state: "PROCESSING", searchUrl: "https://search.example.invalid/post" }
  );
  assert.equal(created.calls.length, 1);
  assert.equal(created.calls[0].method, "POST");
  assert.equal(endpoint(created.calls[0].url), `https://mybusiness.googleapis.com/v4/${postLocation}/localPosts`);
  assert.equal(created.calls[0].headers.authorization, "Bearer synthetic-access-token");
  assert.equal(created.calls[0].headers["content-type"], "application/json");
  assert.equal(created.calls[0].signal, true);
  assert.deepEqual(JSON.parse(created.calls[0].body ?? ""), {
    topicType: "STANDARD",
    summary: "Synthetic update",
    media: [{ mediaFormat: "PHOTO", sourceUrl: imageUrl }]
  });
  const noLink = fakeFetch(() => ({ body: { name: postName, state: "LIVE" } }));
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: noLink.fetchImpl })
      .createLocalPost("synthetic-access-token", postLocation, { summary: "Synthetic update", imageUrl }),
    { name: postName, state: "LIVE" },
    "no searchUrl means the optional field is absent"
  );

  // Create refusals keep only a short code and a parsed delay.
  const rejectedPost = fakeFetch(() => ({ status: 400, body: { error: { message: "provider said synthetic-secret" } } }));
  const rejected = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: rejectedPost.fetchImpl })
    .createLocalPost("synthetic-access-token", postLocation, { summary: "Synthetic update", imageUrl }).then(() => null, e => e));
  assert.deepEqual([rejected.status, rejected.code, rejected.retryAfterMs], [400, "google_http_400", 0]);
  const forbiddenPost = fakeFetch(() => ({ status: 403, body: { error: { message: "provider said synthetic-secret" } } }));
  const forbidden = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: forbiddenPost.fetchImpl })
    .createLocalPost("synthetic-access-token", postLocation, { summary: "Synthetic update", imageUrl }).then(() => null, e => e));
  assert.deepEqual([forbidden.status, forbidden.code], [403, "google_http_403"]);
  const limitedPost = fakeFetch(() => ({ status: 429, headers: { "retry-after": "3" }, body: {} }));
  const throttledPost = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: limitedPost.fetchImpl })
    .createLocalPost("synthetic-access-token", postLocation, { summary: "Synthetic update", imageUrl }).then(() => null, e => e));
  assert.deepEqual([throttledPost.status, throttledPost.code, throttledPost.retryAfterMs], [429, "google_http_429", 3000]);

  // State is read back with GET on the returned post name.
  const read = fakeFetch(() => ({ body: { name: postName, state: "LIVE", summary: "Synthetic update" } }));
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: read.fetchImpl }).getLocalPost("synthetic-access-token", postName),
    { state: "LIVE" }
  );
  assert.equal(read.calls.length, 1);
  assert.equal(read.calls[0].method, "GET");
  assert.equal(endpoint(read.calls[0].url), `https://mybusiness.googleapis.com/v4/${postName}`);
  assert.equal(read.calls[0].headers.authorization, "Bearer synthetic-access-token");
  const noState = fakeFetch(() => ({ body: { name: postName } }));
  assert.equal(
    refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: noState.fetchImpl })
      .getLocalPost("synthetic-access-token", postName).then(() => null, e => e)).code,
    "bad_response"
  );

  // Invalid post name and over-limit/empty summary and non-HTTPS image are refused before any fetch.
  const badNameFetch = fakeFetch(() => ({ body: { state: "LIVE" } }));
  const badName = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: badNameFetch.fetchImpl })
    .getLocalPost("synthetic-access-token", `${postLocation}/localPosts/../p1`).then(() => null, e => e));
  assert.equal(badName.code, "bad_post_name");
  assert.equal(badNameFetch.calls.length, 0);
  const longFetch = fakeFetch(() => ({ body: { name: postName, state: "LIVE" } }));
  const tooLong = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: longFetch.fetchImpl })
    .createLocalPost("synthetic-access-token", postLocation, {
      summary: "x".repeat(GOOGLE_LOCAL_POST_MAX_SUMMARY + 1), imageUrl
    }).then(() => null, e => e));
  assert.equal(tooLong.code, "summary_too_long");
  assert.equal(longFetch.calls.length, 0);
  const boundary = fakeFetch(() => ({ body: { name: postName, state: "LIVE" } }));
  await googleBusinessClient({ config: CONFIG, fetchImpl: boundary.fetchImpl })
    .createLocalPost("synthetic-access-token", postLocation, { summary: "x".repeat(GOOGLE_LOCAL_POST_MAX_SUMMARY), imageUrl });
  assert.equal(boundary.calls.length, 1, "exactly the guard limit still posts");
  const emptyFetch = fakeFetch(() => ({ body: {} }));
  assert.equal(
    refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: emptyFetch.fetchImpl })
      .createLocalPost("synthetic-access-token", postLocation, { summary: "   ", imageUrl }).then(() => null, e => e)).code,
    "bad_summary"
  );
  assert.equal(emptyFetch.calls.length, 0);
  const badImageFetch = fakeFetch(() => ({ body: {} }));
  assert.equal(
    refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: badImageFetch.fetchImpl })
      .createLocalPost("synthetic-access-token", postLocation, { summary: "Synthetic update", imageUrl: "http://cdn.example.invalid/card.png" })
      .then(() => null, e => e)).code,
    "bad_image_url"
  );
  assert.equal(badImageFetch.calls.length, 0);

  // #323 part 1: performance metrics, offline. One GET with repeated dailyMetrics
  // and dotted date parts; the account prefix in the stored name is stripped.
  const dated = (day: number, value?: string) => ({
    date: { year: 2026, month: 11, day },
    ...(value === undefined ? {} : { value })
  });
  const series = (metric: string, datedValues: unknown[], extra: Record<string, unknown> = {}) => ({
    dailyMetric: metric,
    timeSeries: { datedValues },
    ...extra
  });
  const performanceFetch = fakeFetch(() => ({
    body: {
      multiDailyMetricTimeSeries: [{
        dailyMetricTimeSeries: [
          series("BUSINESS_IMPRESSIONS_DESKTOP_MAPS", [dated(20, "2"), dated(21, "1")]),
          series("BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", [dated(20, "3")]),
          series("BUSINESS_IMPRESSIONS_MOBILE_MAPS", [dated(20, "4")]),
          series("BUSINESS_IMPRESSIONS_MOBILE_SEARCH", [dated(20, "5")]),
          series("CALL_CLICKS", [dated(20), dated(21, "3")]),
          series("WEBSITE_CLICKS", [dated(20, "7")]),
          series("BUSINESS_DIRECTION_REQUESTS", [dated(20, "0")]),
          series("BUSINESS_BOOKINGS", [dated(20, "99")]),
          series("CALL_CLICKS", [dated(20, "50")], { dailySubEntityType: { key: "DEVICE", value: "MOBILE" } }),
          series("WEBSITE_CLICKS", [dated(19, "88")])
        ]
      }]
    }
  }));
  const performance = googleBusinessClient({ config: CONFIG, fetchImpl: performanceFetch.fetchImpl });
  const range = { start: "2026-11-20", end: "2026-11-21" };
  assert.deepEqual(
    await performance.fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range),
    [
      { date: "2026-11-20", metric: "views", value: 14 },
      { date: "2026-11-20", metric: "calls", value: 0 },
      { date: "2026-11-20", metric: "websiteClicks", value: 7 },
      { date: "2026-11-20", metric: "directions", value: 0 },
      { date: "2026-11-21", metric: "views", value: 1 },
      { date: "2026-11-21", metric: "calls", value: 3 }
    ],
    "missing value means a reported zero; impressions are summed; other metrics and breakdowns are ignored"
  );
  assert.equal(performanceFetch.calls.length, 1, "all seven metrics fit in one request");
  const perfCall = performanceFetch.calls[0];
  assert.equal(perfCall.method, "GET");
  assert.equal(endpoint(perfCall.url), "https://businessprofileperformance.googleapis.com/v1/locations/l1:fetchMultiDailyMetricsTimeSeries");
  assert.equal(perfCall.headers.authorization, "Bearer synthetic-access-token");
  assert.equal(perfCall.headers.accept, "application/json");
  assert.equal(perfCall.signal, true);
  assert.deepEqual(perfCall.url.searchParams.getAll("dailyMetrics"), [...GOOGLE_PERFORMANCE_DAILY_METRICS]);
  const perfParams = new URLSearchParams(perfCall.url.searchParams);
  perfParams.delete("dailyMetrics");
  assert.deepEqual(Object.fromEntries(perfParams.entries()), {
    "dailyRange.start_date.year": "2026",
    "dailyRange.start_date.month": "11",
    "dailyRange.start_date.day": "20",
    "dailyRange.end_date.year": "2026",
    "dailyRange.end_date.month": "11",
    "dailyRange.end_date.day": "21"
  });
  const alreadyShort = fakeFetch(() => ({ body: {} }));
  await googleBusinessClient({ config: CONFIG, fetchImpl: alreadyShort.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "locations/l1", range);
  assert.equal(alreadyShort.calls.length, 1, "an already-normalised name is accepted");
  assert.equal(endpoint(alreadyShort.calls[0].url), "https://businessprofileperformance.googleapis.com/v1/locations/l1:fetchMultiDailyMetricsTimeSeries");
  const omittedSeries = fakeFetch(() => ({ body: {} }));
  assert.deepEqual(
    await googleBusinessClient({ config: CONFIG, fetchImpl: omittedSeries.fetchImpl })
      .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range),
    [],
    "a metric Google does not return is not invented as a zero"
  );

  // Performance refusals use the same short codes as the other Google calls.
  const perfBadRequest = fakeFetch(() => ({ status: 400, body: { error: { message: "provider said synthetic-secret" } } }));
  const perf400 = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: perfBadRequest.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range).then(() => null, e => e));
  assert.deepEqual([perf400.status, perf400.code], [400, "google_http_400"]);
  const perfForbidden = fakeFetch(() => ({ status: 403, body: {} }));
  const perf403 = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: perfForbidden.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range).then(() => null, e => e));
  assert.deepEqual([perf403.status, perf403.code], [403, "google_http_403"]);
  const perfLimited = fakeFetch(() => ({ status: 429, headers: { "retry-after": "4" }, body: {} }));
  const perf429 = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: perfLimited.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range).then(() => null, e => e));
  assert.deepEqual([perf429.status, perf429.code, perf429.retryAfterMs], [429, "google_http_429", 4000]);
  const perfServer = fakeFetch(() => ({ status: 500, body: { error: { message: "provider said synthetic-secret" } } }));
  const perf500 = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: perfServer.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range).then(() => null, e => e));
  assert.deepEqual([perf500.status, perf500.code], [500, "google_http_500"]);
  const perfOffline = fakeFetch(() => ({ fail: true }));
  const perfNetwork = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: perfOffline.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range).then(() => null, e => e));
  assert.deepEqual([perfNetwork.status, perfNetwork.code], [0, "network"]);

  // A malformed provider response is a short code, never leaked provider text.
  for (const body of [
    { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [series("CALL_CLICKS", [dated(20, "twelve")])] }] },
    { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [series("CALL_CLICKS", [{ date: { year: 2026, month: 2, day: 30 }, value: "1" }])] }] },
    { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: "not-a-list" }] }
  ]) {
    const malformedPerf = fakeFetch(() => ({ body }));
    const shape = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: malformedPerf.fetchImpl })
      .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", range).then(() => null, e => e));
    assert.deepEqual([shape.status, shape.code], [200, "bad_response"]);
  }

  // Every input is checked before a network call: names, dates, order, length, token.
  const invalidInputs: Array<[string, string, { start: string; end: string }, string, string]> = [
    ["synthetic-access-token", "locations/../l1", range, "bad_location", "bad location"],
    ["synthetic-access-token", "accounts/aa/locations/l1/extra", range, "bad_location", "extra path segment"],
    ["", "accounts/aa/locations/l1", range, "bad_access_token", "empty token"],
    ["synthetic-access-token", "accounts/aa/locations/l1", { start: "2026-11-30T00:00:00Z", end: "2026-12-01" }, "bad_date", "timestamp"],
    ["synthetic-access-token", "accounts/aa/locations/l1", { start: "2026-02-30", end: "2026-03-01" }, "bad_date", "impossible date"],
    ["synthetic-access-token", "accounts/aa/locations/l1", { start: "2026-1-01", end: "2026-01-02" }, "bad_date", "unpadded month"],
    ["synthetic-access-token", "accounts/aa/locations/l1", { start: "2026-11-22", end: "2026-11-21" }, "bad_range", "reversed range"],
    ["synthetic-access-token", "accounts/aa/locations/l1", { start: "2025-11-29", end: "2026-11-30" }, "range_too_long", "over the local guard"],
    ["synthetic-access-token", "accounts/aa/locations/l1", { start: undefined as unknown as string, end: "2026-11-21" }, "bad_date", "missing date"]
  ];
  for (const [token, location, dates, code, label] of invalidInputs) {
    const guarded = fakeFetch(() => ({ body: {} }));
    const error = refusal(await googleBusinessClient({ config: CONFIG, fetchImpl: guarded.fetchImpl })
      .fetchDailyMetrics(token, location, dates).then(() => null, e => e));
    assert.equal(error.code, code, label);
    assert.equal(guarded.calls.length, 0, `${label} is rejected before any fetch`);
  }
  assert.equal(GOOGLE_PERFORMANCE_MAX_RANGE_DAYS, 366, "one request is capped at a leap year");
  const atGuard = fakeFetch(() => ({ body: {} }));
  await googleBusinessClient({ config: CONFIG, fetchImpl: atGuard.fetchImpl })
    .fetchDailyMetrics("synthetic-access-token", "accounts/aa/locations/l1", { start: "2025-11-30", end: "2026-11-30" });
  assert.equal(atGuard.calls.length, 1, "exactly the guard limit still calls");
  assert.deepEqual(GOOGLE_PERFORMANCE_METRICS, ["views", "calls", "websiteClicks", "directions"]);

  // No thrown message carries a token, code, secret or provider error text.
  assert.ok(errors.length >= 9, "every failure path was exercised");
  for (const error of errors) {
    assert.equal(error.message, (error as GoogleApiError).code, "errors carry only a short code");
    for (const secret of SECRETS) {
      assert.ok(!error.message.includes(secret), `error leaked ${secret}`);
    }
  }

  console.log("Google Business live client tests passed (injected fetch, no live calls)");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
