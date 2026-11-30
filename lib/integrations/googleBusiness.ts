// Google Business Profile OAuth and read-only REST client (#46). No SDK: the
// documented REST calls use the global fetch, and injecting `fetchImpl` keeps
// tests offline. Tokens, codes, the client secret and provider error text never
// enter a log line or an error message; callers only see a short code.
export const GOOGLE_BUSINESS_SCOPE = "https://www.googleapis.com/auth/business.manage";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const ACCOUNTS_URL = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts";
const LOCATIONS_BASE = "https://mybusinessbusinessinformation.googleapis.com/v1";
// The v4 Google My Business API hosts both reviews and local posts.
const REVIEWS_BASE = "https://mybusiness.googleapis.com/v4";
// #323: Performance is a separate service, and its methods take locations/{locationId}
// (not the accounts/{a}/locations/{l} names we store on google_connections).
const PERFORMANCE_BASE = "https://businessprofileperformance.googleapis.com/v1";
const TIMEOUT_MS = 15_000;
const MAX_PAGES = 10;
const ACCOUNT_NAME = /^accounts\/[^/]+$/;
const LOCATION_NAME = /^accounts\/[^/]+\/locations\/[^/]+$/;
const BUSINESS_LOCATION_NAME = /^(?:accounts\/([^/]+)\/)?locations\/([^/]+)$/;
// Restrict post names to URL-safe segments: a name is interpolated into a path, never URL-encoded.
const LOCAL_POST_NAME = /^accounts\/[A-Za-z0-9_-]+\/locations\/[A-Za-z0-9_-]+\/localPosts\/[A-Za-z0-9_-]+$/;
/**
 * Local guard, not a confirmed Google limit: the API reference describes `summary`
 * with no maximum and the help pages read on 2026-11-29 state none. 1,500 is the
 * widely reported UI cap; the owner-approved live test must settle the real value.
 */
export const GOOGLE_LOCAL_POST_MAX_SUMMARY = 1500;

/**
 * #323: the seven `DailyMetric` enum values we request in one call. Repeated
 * `dailyMetrics` query parameters are documented by Google; these values are
 * not deprecated in the enum read on 2026-11-30.
 */
export const GOOGLE_PERFORMANCE_DAILY_METRICS = [
  "BUSINESS_IMPRESSIONS_DESKTOP_MAPS",
  "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH",
  "BUSINESS_IMPRESSIONS_MOBILE_MAPS",
  "BUSINESS_IMPRESSIONS_MOBILE_SEARCH",
  "CALL_CLICKS",
  "WEBSITE_CLICKS",
  "BUSINESS_DIRECTION_REQUESTS"
] as const;
/** The four rows we store per day; `views` is the sum of the four impression metrics. */
export const GOOGLE_PERFORMANCE_METRICS = ["views", "calls", "websiteClicks", "directions"] as const;
/**
 * Local guard, not a documented Google limit: Google's current reference does
 * not state a maximum daily range, so we cap one request at a leap year. Callers
 * wanting longer histories must split the range into several requests.
 */
export const GOOGLE_PERFORMANCE_MAX_RANGE_DAYS = 366;

const STARS: Record<string, number> = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

type Env = Record<string, string | undefined>;

export type GoogleBusinessConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
};

/** A provider refusal, a malformed response or a transport failure, reduced to a short code. */
export class GoogleApiError extends Error {
  constructor(public status: number, public code: string, public retryAfterMs = 0) {
    super(code);
    this.name = "GoogleApiError";
  }
}

export type GoogleReview = {
  reviewId: string;
  rating: number;
  comment: string;
  reviewerName: string | null;
  createTime: string;
  updateTime: string;
};

export type GoogleLocation = { name: string; title: string; address: string | null };
export type GoogleTokens = { refreshToken: string; accessToken: string; scope: string };
/** What the local-post client returns; `state` is an output-only LocalPostState enum value. */
export type GoogleLocalPost = { name: string; state: string; searchUrl?: string };
export type GoogleLocalPostInput = { summary: string; imageUrl: string };

/** #323 contract, implemented here structurally so the worker need not import this file's types. */
export type GooglePerformanceMetric = (typeof GOOGLE_PERFORMANCE_METRICS)[number];
/** One row per day per metric; `date` is the location's calendar day as Google reports it. */
export type GoogleDailyMetric = { date: string; metric: GooglePerformanceMetric; value: number };
export type GoogleDailyMetricRange = { start: string; end: string };

/** The read-only contract the existing sync already consumes. */
export interface GoogleReviewsClient {
  refreshAccessToken(refreshToken: string): Promise<string>;
  listReviews(accessToken: string, location: string, pageToken?: string): Promise<{ reviews: GoogleReview[]; nextPageToken?: string }>;
  revoke(refreshToken: string): Promise<void>;
}

export interface GoogleBusinessClient extends GoogleReviewsClient {
  exchangeCode(code: string): Promise<GoogleTokens>;
  listLocations(accessToken: string): Promise<GoogleLocation[]>;
  /** #312 part 1: offline write/read client. No route or worker calls these yet. */
  createLocalPost(accessToken: string, location: string, input: GoogleLocalPostInput): Promise<GoogleLocalPost>;
  getLocalPost(accessToken: string, postName: string): Promise<{ state: string }>;
  /** #323 part 1: profile-level daily metrics. Offline; no worker calls it yet. */
  fetchDailyMetrics(accessToken: string, locationName: string, range: GoogleDailyMetricRange): Promise<GoogleDailyMetric[]>;
}

function value(env: Env, key: string): string | null {
  const trimmed = env[key]?.trim();
  return trimmed || null;
}

/**
 * Read at request time. The Business Profile grant uses the same OAuth client as
 * Google sign-in with a broader scope, so both credentials are required. Missing
 * credentials or a missing redirect base returns null and the caller fails closed.
 */
export function googleBusinessConfig(env: Env = process.env): GoogleBusinessConfig | null {
  const clientId = value(env, "GOOGLE_CLIENT_ID");
  const clientSecret = value(env, "GOOGLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) return null;
  const base = value(env, "NEXTAUTH_URL")?.replace(/\/+$/, "");
  const redirectUri = value(env, "GOOGLE_BUSINESS_REDIRECT_URI") ?? (base ? `${base}/api/google/callback` : null);
  if (!redirectUri) return null;
  return { clientId, clientSecret, redirectUri };
}

/** The owner-consent dialog. The state is supplied by the connect route, never by the caller. */
export function googleAuthorizeUrl(config: GoogleBusinessConfig, state: string): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: GOOGLE_BUSINESS_SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "false",
    state
  }).toString();
  return url.toString();
}

type Options = { config: GoogleBusinessConfig; fetchImpl?: typeof fetch; timeoutMs?: number };
type Parsed = { status: number; body: unknown };
type Json = Record<string, unknown>;

function isJson(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** A sourceUrl must be an absolute HTTPS address with no credentials embedded in it. */
function isPublicHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** Only the output-only fields we expose; an unknown shape is a bad response, never leaked. */
function localPostOf(body: Json): GoogleLocalPost {
  if (typeof body.name !== "string" || !LOCAL_POST_NAME.test(body.name)
    || typeof body.state !== "string" || !body.state) {
    throw new GoogleApiError(200, "bad_response");
  }
  const post: GoogleLocalPost = { name: body.name, state: body.state };
  if (typeof body.searchUrl === "string" && body.searchUrl) post.searchUrl = body.searchUrl;
  return post;
}

/** Retry-After is seconds, never a header value we echo into an error. */
function retryAfterMs(header: string | null): number {
  if (!header) return 0;
  const match = /^(\d{1,9})$/.exec(header.trim());
  const seconds = match ? Number(match[1]) : 0;
  return Number.isFinite(seconds) ? seconds * 1000 : 0;
}

/** Google leaves an empty list out of the response entirely; anything but an array or nothing is malformed. */
function listField(body: Json, key: string): unknown[] {
  const value = body[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new GoogleApiError(200, "bad_response");
  return value;
}

/** A `YYYY-MM-DD` input or provider date, validated as a real Gregorian day. */
function parseDay(input: unknown, code: string, status = 0): { year: number; month: number; day: number; iso: string; epoch: number } {
  if (typeof input !== "string") throw new GoogleApiError(status, code);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!match) throw new GoogleApiError(status, code);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) throw new GoogleApiError(status, code);
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(0, 0, 0, 0);
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() + 1 !== month || utc.getUTCDate() !== day) {
    throw new GoogleApiError(status, code);
  }
  return { year, month, day, iso: input, epoch: utc.getTime() / 86_400_000 };
}

/** Stored names carry an account prefix; the Performance API only wants locations/{id}. */
function performanceLocation(location: string): string {
  const match = typeof location === "string" ? BUSINESS_LOCATION_NAME.exec(location) : null;
  if (!match || !/^[A-Za-z0-9_-]+$/.test(match[2])) throw new GoogleApiError(0, "bad_location");
  return `locations/${match[2]}`;
}

/** Google omits `value` when the count is zero; every other shape is a bad response. */
function dailyValue(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new GoogleApiError(200, "bad_response");
  const count = Number(value);
  if (!Number.isSafeInteger(count)) throw new GoogleApiError(200, "bad_response");
  return count;
}

const GOOGLE_TO_PERFORMANCE_METRIC: Record<string, GooglePerformanceMetric> = {
  BUSINESS_IMPRESSIONS_DESKTOP_MAPS: "views",
  BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: "views",
  BUSINESS_IMPRESSIONS_MOBILE_MAPS: "views",
  BUSINESS_IMPRESSIONS_MOBILE_SEARCH: "views",
  CALL_CLICKS: "calls",
  WEBSITE_CLICKS: "websiteClicks",
  BUSINESS_DIRECTION_REQUESTS: "directions"
};

/** Flatten the nested response into dated rows, summing impressions into `views`. */
function dailyMetricsOf(body: Json, from: number, to: number): GoogleDailyMetric[] {
  const byMetric = new Map<GooglePerformanceMetric, Map<string, number>>();
  for (const group of listField(body, "multiDailyMetricTimeSeries")) {
    if (!isJson(group)) throw new GoogleApiError(200, "bad_response");
    for (const tuple of listField(group, "dailyMetricTimeSeries")) {
      if (!isJson(tuple)) throw new GoogleApiError(200, "bad_response");
      // We never request a breakdown; skip one if Google returns it so we cannot double count.
      if (tuple.dailySubEntityType !== undefined && tuple.dailySubEntityType !== null) continue;
      const metric = typeof tuple.dailyMetric === "string" ? GOOGLE_TO_PERFORMANCE_METRIC[tuple.dailyMetric] : undefined;
      if (!metric) continue;
      if (!isJson(tuple.timeSeries)) throw new GoogleApiError(200, "bad_response");
      let perDay = byMetric.get(metric);
      if (!perDay) { perDay = new Map(); byMetric.set(metric, perDay); }
      for (const point of listField(tuple.timeSeries, "datedValues")) {
        if (!isJson(point)) throw new GoogleApiError(200, "bad_response");
        const date = parseDay(
          isJson(point.date)
            ? `${String(point.date.year).padStart(4, "0")}-${String(point.date.month).padStart(2, "0")}-${String(point.date.day).padStart(2, "0")}`
            : null,
          "bad_response",
          200
        );
        if (date.epoch < from || date.epoch > to) continue;
        perDay.set(date.iso, (perDay.get(date.iso) ?? 0) + dailyValue(point.value));
      }
    }
  }
  const dates = new Set<string>();
  for (const perDay of byMetric.values()) for (const date of perDay.keys()) dates.add(date);
  const rows: GoogleDailyMetric[] = [];
  for (const date of [...dates].sort()) {
    for (const metric of GOOGLE_PERFORMANCE_METRICS) {
      const perDay = byMetric.get(metric);
      const value = perDay?.get(date);
      if (value !== undefined) rows.push({ date, metric, value });
    }
  }
  return rows;
}

function addressOf(value: unknown): string | null {
  if (!isJson(value)) return null;
  const lines = Array.isArray(value.addressLines)
    ? value.addressLines.filter((line): line is string => typeof line === "string" && Boolean(line.trim()))
    : [];
  const locality = typeof value.locality === "string" && value.locality.trim() ? value.locality.trim() : null;
  const region = typeof value.administrativeArea === "string" && value.administrativeArea.trim() ? value.administrativeArea.trim() : null;
  const parts = [...lines, ...(locality ? [locality] : []), ...(region ? [region] : [])];
  return parts.length ? parts.join(", ") : null;
}

function reviewOf(value: unknown): GoogleReview | null {
  if (!isJson(value)) return null;
  const reviewer = isJson(value.reviewer) ? value.reviewer : {};
  const anonymous = reviewer.isAnonymous === true;
  const name = typeof reviewer.displayName === "string" && reviewer.displayName && !anonymous ? reviewer.displayName : null;
  return {
    reviewId: typeof value.reviewId === "string" ? value.reviewId : "",
    // Unknown enums map to 0 so syncReviews skips the row rather than inventing a rating.
    rating: typeof value.starRating === "string" ? STARS[value.starRating] ?? 0 : 0,
    comment: typeof value.comment === "string" ? value.comment : "",
    reviewerName: name,
    createTime: typeof value.createTime === "string" ? value.createTime : "",
    updateTime: typeof value.updateTime === "string" ? value.updateTime : ""
  };
}

class RestGoogleBusinessClient implements GoogleBusinessClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: Options) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** One HTTP call: transport and provider refusals become short sanitized codes. */
  private async send(url: URL, init: RequestInit): Promise<Parsed> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? TIMEOUT_MS)
      });
    } catch {
      throw new GoogleApiError(0, "network");
    }
    let body: unknown = null;
    try { body = await response.json(); } catch { /* reported by the caller below */ }
    if (!response.ok) {
      // syncReviews depends on this exact code to revoke expired consent.
      if (response.status === 400 && isJson(body) && body.error === "invalid_grant") {
        throw new GoogleApiError(400, "invalid_grant");
      }
      const delay = response.status === 429 || response.status === 503
        ? retryAfterMs(response.headers.get("retry-after"))
        : 0;
      throw new GoogleApiError(response.status, `google_http_${response.status}`, delay);
    }
    return { status: response.status, body };
  }

  private async json<T extends Json>(url: URL, init: RequestInit): Promise<T> {
    const { status, body } = await this.send(url, init);
    if (!isJson(body)) throw new GoogleApiError(status, "bad_response");
    return body as T;
  }

  private authorized(accessToken: string): RequestInit {
    return { method: "GET", headers: { accept: "application/json", authorization: `Bearer ${accessToken}` } };
  }

  private post(fields: Record<string, string>): RequestInit {
    return {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString()
    };
  }

  private paged(base: URL, token: string | undefined): URL {
    const url = new URL(base.toString());
    if (token) url.searchParams.set("pageToken", token);
    return url;
  }

  async exchangeCode(code: string): Promise<GoogleTokens> {
    const body = await this.json<Json>(new URL(TOKEN_URL), this.post({
      grant_type: "authorization_code",
      code,
      client_id: this.options.config.clientId,
      client_secret: this.options.config.clientSecret,
      redirect_uri: this.options.config.redirectUri
    }));
    const refreshToken = body.refresh_token;
    if (typeof refreshToken !== "string" || !refreshToken) throw new GoogleApiError(200, "missing_refresh_token");
    const accessToken = body.access_token;
    const scope = body.scope;
    if (typeof accessToken !== "string" || !accessToken || typeof scope !== "string") {
      throw new GoogleApiError(200, "bad_response");
    }
    // A plain sign-in grant is not enough: the owner must have approved management.
    if (!scope.split(/\s+/).includes(GOOGLE_BUSINESS_SCOPE)) throw new GoogleApiError(200, "missing_scope");
    return { refreshToken, accessToken, scope };
  }

  async refreshAccessToken(refreshToken: string): Promise<string> {
    const body = await this.json<Json>(new URL(TOKEN_URL), this.post({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.options.config.clientId,
      client_secret: this.options.config.clientSecret
    }));
    const accessToken = body.access_token;
    if (typeof accessToken !== "string" || !accessToken) throw new GoogleApiError(200, "bad_response");
    return accessToken;
  }

  async listLocations(accessToken: string): Promise<GoogleLocation[]> {
    const accounts: string[] = [];
    const seenAccounts = new Set<string>();
    const base = new URL(ACCOUNTS_URL);
    let next: URL | null = base;
    for (let page = 0; next && page < MAX_PAGES; page += 1) {
      const body: Json = await this.json<Json>(next, this.authorized(accessToken));
      // Google omits empty lists, so a missing field means none; any other shape is malformed.
      const rawAccounts = listField(body, "accounts");
      for (const raw of rawAccounts) {
        if (isJson(raw) && typeof raw.name === "string" && ACCOUNT_NAME.test(raw.name) && !seenAccounts.has(raw.name)) {
          seenAccounts.add(raw.name);
          accounts.push(raw.name);
        }
      }
      next = typeof body.nextPageToken === "string" && body.nextPageToken ? this.paged(base, body.nextPageToken) : null;
    }

    const locations: GoogleLocation[] = [];
    const seenLocations = new Set<string>();
    for (const account of accounts) {
      const accountId = account.slice("accounts/".length);
      const locationBase = new URL(`${LOCATIONS_BASE}/${account}/locations`);
      locationBase.search = new URLSearchParams({
        readMask: "name,title,storefrontAddress",
        pageSize: "100"
      }).toString();
      let locationPage: URL | null = locationBase;
      for (let page = 0; locationPage && page < MAX_PAGES; page += 1) {
        const body: Json = await this.json<Json>(locationPage, this.authorized(accessToken));
        for (const raw of listField(body, "locations")) {
          if (!isJson(raw)) continue;
          const match = typeof raw.name === "string" ? BUSINESS_LOCATION_NAME.exec(raw.name) : null;
          if (!match) continue;
          const name = `accounts/${match[1] ?? accountId}/locations/${match[2]}`;
          if (seenLocations.has(name)) continue;
          seenLocations.add(name);
          locations.push({
            name,
            title: typeof raw.title === "string" && raw.title ? raw.title : name,
            address: addressOf(raw.storefrontAddress)
          });
        }
        locationPage = typeof body.nextPageToken === "string" && body.nextPageToken
          ? this.paged(locationBase, body.nextPageToken)
          : null;
      }
    }
    return locations;
  }

  async listReviews(accessToken: string, location: string, pageToken?: string): Promise<{ reviews: GoogleReview[]; nextPageToken?: string }> {
    if (!LOCATION_NAME.test(location)) throw new GoogleApiError(0, "bad_location");
    const url = new URL(`${REVIEWS_BASE}/${location}/reviews`);
    url.search = new URLSearchParams({ pageSize: "50", ...(pageToken ? { pageToken } : {}) }).toString();
    const body = await this.json<Json>(url, this.authorized(accessToken));
    const reviews = listField(body, "reviews").map(reviewOf).filter((review): review is GoogleReview => Boolean(review));
    if (typeof body.nextPageToken !== "string" || !body.nextPageToken) return { reviews };
    return { reviews, nextPageToken: body.nextPageToken };
  }

  /**
   * #312: a standard "What's new" local post with one photo. Local posts take media
   * from a public sourceUrl only (no byte upload), so the caller passes an HTTPS URL
   * Google can fetch. Validation happens before any network call; errors stay short.
   */
  async createLocalPost(accessToken: string, location: string, input: GoogleLocalPostInput): Promise<GoogleLocalPost> {
    if (!LOCATION_NAME.test(location)) throw new GoogleApiError(0, "bad_location");
    if (!input || typeof input.summary !== "string" || !input.summary.trim()) throw new GoogleApiError(0, "bad_summary");
    if (input.summary.length > GOOGLE_LOCAL_POST_MAX_SUMMARY) throw new GoogleApiError(0, "summary_too_long");
    if (typeof input.imageUrl !== "string" || !isPublicHttpsUrl(input.imageUrl)) throw new GoogleApiError(0, "bad_image_url");
    const body = await this.json<Json>(new URL(`${REVIEWS_BASE}/${location}/localPosts`), {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        topicType: "STANDARD",
        summary: input.summary,
        media: [{ mediaFormat: "PHOTO", sourceUrl: input.imageUrl }]
      })
    });
    return localPostOf(body);
  }

  /** #312: read the output-only state back, so a caller never trusts the create response alone. */
  async getLocalPost(accessToken: string, postName: string): Promise<{ state: string }> {
    if (!LOCAL_POST_NAME.test(postName)) throw new GoogleApiError(0, "bad_post_name");
    const body = await this.json<Json>(new URL(`${REVIEWS_BASE}/${postName}`), this.authorized(accessToken));
    if (typeof body.state !== "string" || !body.state) throw new GoogleApiError(200, "bad_response");
    return { state: body.state };
  }

  /**
   * #323 part 1: one request for all seven daily metrics. All validation is
   * local and happens before any fetch; provider text and tokens are never
   * echoed. Dates are Google's location-calendar days (the API has no timezone
   * parameter), so this client does not reinterpret them in our timezone.
   */
  async fetchDailyMetrics(accessToken: string, locationName: string, range: GoogleDailyMetricRange): Promise<GoogleDailyMetric[]> {
    if (typeof accessToken !== "string" || !accessToken.trim()) throw new GoogleApiError(0, "bad_access_token");
    const location = performanceLocation(locationName);
    if (!range || typeof range !== "object") throw new GoogleApiError(0, "bad_range");
    const start = parseDay(range.start, "bad_date");
    const end = parseDay(range.end, "bad_date");
    if (start.epoch > end.epoch) throw new GoogleApiError(0, "bad_range");
    const days = end.epoch - start.epoch + 1;
    if (days > GOOGLE_PERFORMANCE_MAX_RANGE_DAYS) throw new GoogleApiError(0, "range_too_long");

    const url = new URL(`${PERFORMANCE_BASE}/${location}:fetchMultiDailyMetricsTimeSeries`);
    for (const metric of GOOGLE_PERFORMANCE_DAILY_METRICS) url.searchParams.append("dailyMetrics", metric);
    url.searchParams.set("dailyRange.start_date.year", String(start.year));
    url.searchParams.set("dailyRange.start_date.month", String(start.month));
    url.searchParams.set("dailyRange.start_date.day", String(start.day));
    url.searchParams.set("dailyRange.end_date.year", String(end.year));
    url.searchParams.set("dailyRange.end_date.month", String(end.month));
    url.searchParams.set("dailyRange.end_date.day", String(end.day));
    const body = await this.json<Json>(url, this.authorized(accessToken));
    return dailyMetricsOf(body, start.epoch, end.epoch);
  }

  async revoke(refreshToken: string): Promise<void> {
    // Google answers 200 with an empty body; revoke deliberately ignores it.
    await this.send(new URL(REVOKE_URL), this.post({ token: refreshToken }));
  }
}

export function googleBusinessClient(options: Options): GoogleBusinessClient {
  return new RestGoogleBusinessClient(options);
}
