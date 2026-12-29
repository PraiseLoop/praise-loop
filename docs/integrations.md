# Integrations

Feasibility gates, dated official references and owner setup for third-party providers. None of these integrations is live yet.

## Transactional email (#155) — checked 2026-10-30

Status: the transport and its tests exist, but **no live send has been run**: there is
no owner Resend account or API key in this session. #155 stays open and #152's email
issues stay blocked until the owner actions below are done and one test message is
recorded. Tests and the dev stack never send.

### Chosen provider and comparison

Resend, through its HTTP send API (`POST https://api.resend.com/emails`) with a
plain-text body and an optional `Idempotency-Key`. Resend was compared with the
alternatives on 2026-10-30:

| Option | Free tier | Paid entry | Domain and authentication | Why not chosen |
| --- | --- | --- | --- | --- |
| [Resend](https://resend.com/pricing) | 3,000/month, 100/day, 3 domains | $20/month for 50,000 | Verified own domain, SPF/DKIM/DMARC, automatic hard-bounce suppression, webhooks | **Chosen**: smallest setup, free tier covers the pilot, plain `text` field, no SDK needed |
| [Postmark](https://postmarkapp.com/pricing) | 100/month | $15/month for 10,000 | Verified domain, DKIM/SPF/DMARC, suppression, strong deliverability reputation | 100 free messages is too small once codes are re-sent; double the entry price |
| [Amazon SES](https://aws.amazon.com/ses/pricing/) | No standing free allowance assumed | $0.16 per 1,000 (Essentials) | Own domain, DKIM/SPF/DMARC, reputation dashboards | Needs AWS account, IAM policy and production-access approval before arbitrary recipients |
| [Cloudflare Email Service](https://developers.cloudflare.com/email-service/platform/pricing/) | Sending needs Workers Paid | 3,000/month included, then $0.35 per 1,000 | Own domain, DKIM/SPF/DMARC, API token | Sending is beta; the Tunnel does not remove the account/token work |
| Plain SMTP to a mailbox provider | Depends on provider | Depends on provider | Provider-specific | Rejected: adds credential/connection management without removing the provider; every option above offers SMTP if needed |

All options need a real domain the owner controls ([#90](https://github.com/PraiseLoop/praise-loop/issues/90)).
Resend will not send from its shared domain to arbitrary recipients: a verified
domain is required, and the shared sender only reaches the account owner's own
address. That owner address is enough for the first live test, but not for pilot
owners.

### Verified official interfaces and references

Fetched 2026-10-30:

- [Send email](https://resend.com/docs/api-reference/emails/send-email): `from`,
  one or more `to`, `subject`, and `text`; `Idempotency-Key` deduplicates for 24
  hours and is at most 256 characters. We send one bare recipient and plain text.
- [Verified domains](https://resend.com/docs/dashboard/domains/introduction): sending
  requires a domain you own; Resend recommends a subdomain (for example
  `mail.example.com`) so transactional reputation is separate from other mail.
- [Cloudflare DNS setup](https://resend.com/docs/dashboard/domains/cloudflare): DKIM
  TXT (`resend._domainkey...`), SPF TXT and MX on the `send` subdomain, all
  **DNS only** (never proxied); verification often takes minutes and can take up to
  72 hours.
- [DMARC](https://resend.com/docs/dashboard/domains/dmarc): start with
  `v=DMARC1; p=none; rua=mailto:...`, confirm `spf=pass dkim=pass dmarc=pass` on real
  messages, then tighten to `quarantine` and `reject`. A verified Resend domain
  already passes SPF and DKIM.
- [Pricing](https://resend.com/pricing): the free plan includes 100 messages/day and
  hard-bounce suppression; webhook endpoints are included for delivery/bounce/
  complaint events. Only a sanitized message id is logged by the real transport.

### Implementation (real transport exists, unverified live)

`lib/email.ts` defines `EmailTransport` with two implementations:

- `fake` (default outside production): appends to an in-memory outbox and writes one
  `email_outbox {...}` log line containing the recipient, subject and body, so a
  developer can read the one-time code in the dev stack. It never calls the network
  and is refused in a production process.
- `resend`: a timeout-bounded `fetch` call. It sends `text` only (no HTML, images,
  tracking pixels or review content), never logs the API key, message body or
  recipient, and maps errors to sanitized codes (`email_auth`, `email_sender`,
  `email_invalid`, `email_throttled`, `email_provider`, `email_timeout`). A 401
  from Resend is `email_auth` (missing or invalid key); a 403 is `email_sender`
  (refused sender: usually an unverified `EMAIL_FROM` domain) unless Resend's error
  name says the key is inactive, suspended or invalid, which stays `email_auth`. A missing `EMAIL_FROM` or
  `RESEND_API_KEY` fails closed with `email_unavailable` and a clear message.

`sendEmail()` throttles per recipient (5/hour) and per sender (100/hour) with a
sliding window before handing the message to the transport. The throttle is
**process-local**: web and worker each get their own budget; replace it with a shared
store if more than one sending process is added. Errors never include the recipient,
and callers must answer sign-in attempts identically whether or not an address has an
account.

`tests/unit/email.test.ts` covers the fake outbox and its log, the plain-text template,
both throttle dimensions and window recovery, invalid recipients/subjects and header
injection, the missing-configuration paths, and the Resend contract against a mocked
`fetch` (success plus 401/403/422/429/5xx/timeout). No test or dev run touches the
network.

### Owner actions to unblock and deliverability checklist

1. Settle the sending domain from #90 and choose a transactional subdomain, for
   example `mail.praise.example.com`. Do not use the root domain if it also has
   human mailboxes.
2. Create the Resend account (owner owns billing and keys) and add that subdomain.
   Put the API key only in runtime secret configuration, never in `.env.example`,
   the repository or logs.
3. In Cloudflare DNS add exactly the records Resend shows: DKIM TXT, SPF TXT and MX
   on the `send` subdomain, all **DNS only**. Click verify in Resend.
4. Add `_dmarc.mail.praise.example.com` with `v=DMARC1; p=none; rua=mailto:<owner
   address>;`. Send a test message, inspect the headers for `spf=pass`,
   `dkim=pass` and `dmarc=pass`, then tighten the policy to `quarantine` and later
   `reject`.
5. Set `EMAIL_TRANSPORT=resend`, `EMAIL_FROM="Praise Loop <no-reply@mail.praise.example.com>"`
   and `RESEND_API_KEY` on the web service (and the worker if it will send), restart,
   and send one message to a test address the owner controls. Record the date and
   sanitized Resend message id here. Until that is done, #152's email issues stay
   blocked.
6. Enable a complaint (and bounce) webhook before wider use and decide how to record
   suppression outside the repo. Keep provider responses, recipients and codes out of
   logs and never reveal whether an address has an account.

## Removed integration: Buffer (#29) — decided 2026-11-27

Buffer was built and tested by the owner, then removed: owners should not need a
Buffer account to use PraiseLoop. Direct Meta publishing (#234) is the only
automatic route in the code, and it cannot be offered until Meta Business
Verification and App Review (#263) are done. Until then owners post approved
drafts themselves through the phone share sheet. The last commit that still
contained Buffer is `92b118f` on `origin/master`; the code and the earlier
research in this file are recoverable from git history. New code must not
reintroduce a Buffer path. The shared off/draft/live safety gate keeps the name
`BUFFER_POSTING_MODE` as a fallback for existing deployments but is documented
as `POSTING_MODE`, which wins when set.

## Google Business Profile feasibility (#46) — checked 2026-10-15

Status when checked (2026-10-15): BLOCKED. No approved developer project, OAuth
client/owner grant or verified permitted live location was available then. No account
configuration, API call, scraping or mock connector was presented as completion.
Issue #46 is closed; see the 2026-11-27 sections below for the shipped sync.

### Current official references

- [Prerequisites](https://developers.google.com/my-business/content/prereqs): API
  access requires an approved developer project. The applicant must manage an
  active verified profile for at least 60 days, with its business website present.
  Request basic access through the official form with the project number using an
  owner/manager email; zero quota is not proof of access. Enable APIs after approval.
- [OAuth implementation](https://developers.google.com/my-business/content/implement-oauth):
  use owner consent with business.manage scope. This broad management scope is not
  a product authorization to edit profiles/reviews; our connector must remain read-only.
- [Review list](https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews/list):
  verified location required; accounts/*/locations/* parent, at most 50 per page,
  pageToken/nextPageToken and updateTime-desc ordering. No documented changed-since
  cursor is assumed; stable review IDs and durable pagination checkpoints are needed.
- [Review data](https://developers.google.com/my-business/content/review-data):
  review ID, comment, rating, reviewer/create time support provenance. Do not invent
  a review permalink when the response does not provide one.
- [API policies](https://developers.google.com/my-business/content/policies):
  authorization, attribution, termination and content-storage obligations apply.
  Limited cached content has a temporary 30-day ceiling and restrictions on
  manipulation/aggregation. Third-party projects and access have additional rules.

The product retains reviews and turns them into edited social graphics. The owner
decided on 2026-11-27 not to ask Google about reusing review text; they are responsible
for what they publish and approve every post. Review sync ships as built. These notes
are not a legal determination. Do not silently repurpose Places API rules, remove
attribution, or scrape instead. The one owner-approved exception is the removable Apify
stopgap below (#232); it is not official API access and is not presented as such.

### Exact owner actions to unblock

1. Confirm paid-pilot demand justifies this P2 integration, as required by #46.
2. Establish the developer's eligible GBP/website and Google Cloud project, request
   basic API access, confirm approval/quota, and enable the official APIs. Do not
   require each pilot business to apply for a supplemental developer project.
3. Register an OAuth consent/client and canonical redirect, complete any required
   verification, and provide credentials through runtime secret configuration.
   Choose an owner-authorized verified test location and consented data scope.
4. Provide external encryption-key management and retention/deletion requirements;
   never place refresh tokens or encryption keys in source, test fixtures or logs.

### Implementation notes after access approval

Reuse #42 ownership, #43 durable queue and #45 identity; do not build parallel auth,
queue or deduplication systems. Add owner connect/location select/disconnect,
authenticated encryption with owner/business-bound associated data, a rotating-key
plan, and revoked/expired consent handling. Persist stable source IDs/checkpoints;
upsert pages transactionally, use bounded rate-limit retries, and retain last sync,
counts and sanitized error codes. Incremental refresh must account for edits and
periodic full reconciliation for deletions; absent pages during an interrupted scan
are not proof of deletion. Never silently mutate approved/published artifacts.

Fixture coverage must include pagination/repeated sync/edits/429/expired tokens,
interrupted import, ownership and disconnect. Live acceptance requires a permitted
location import followed by a duplicate-free refresh, with sanitized evidence.
A retention/deletion migration must preserve draft references while respecting the
resolved policy; do not blindly delete reviews. No connector, schema change, live
acceptance, production configuration or provider permission is claimed by this PR.

### Scaffolding added for #46 (stubbed, not live) — 2026-10-27

Google has not approved Business Profile API access, so the sync is built only
against a `GoogleReviewsClient` interface (`lib/integrations/googleReviews.ts`).
`liveClient()` deliberately throws; tests use scripted fixtures with no network,
credentials or customer content. Migration 015 adds `google_connections`.

Implemented and tested: ownership-checked connect/disconnect; AES-256-GCM refresh
token encryption with owner/business-bound AAD (key `GOOGLE_TOKEN_KEY`, 32 base64
bytes, supplied at runtime; no rotation tooling yet); paged import with a durable
per-page checkpoint; idempotent upserts on the existing review identity key; edits
update only the `reviews` row, never `draft_posts`; bounded retry honoring 429
Retry-After; `invalid_grant` marks the connection `revoked` and drops the token;
disconnect removes the token locally and revokes at Google best-effort; last sync,
count and a sanitized error code are stored.

Still open after the live test: periodic full reconciliation for deleted reviews
and key rotation. The owner's live test passed on 2026-11-27 (see below). Add
`GOOGLE_TOKEN_KEY` to deploy secrets before use.

### Live client built — 2026-11-27

Google has approved Business Profile API access. `lib/integrations/googleBusiness.ts`
now implements the read-only live client behind `GoogleReviewsClient`: owner consent
at `accounts.google.com/o/oauth2/v2/auth` with the `business.manage` scope and
`access_type=offline`, token exchange/refresh/revoke at `oauth2.googleapis.com`,
account and location lookup through the Account Management and Business Information
v1 APIs (including `nextPageToken` paging), and review listing through the v4
`accounts/{a}/locations/{l}/reviews` endpoint. It reuses `GOOGLE_CLIENT_ID` and
`GOOGLE_CLIENT_SECRET` from Google sign-in, with optional `GOOGLE_BUSINESS_REDIRECT_URI`
defaulting to `${NEXTAUTH_URL}/api/google/callback`; all values are read at request
time and a missing one fails closed. `liveClient()` returns this client only when
configured. The connect routes, picker and status view are described below, and
the worker schedule below them. The owner's live test is noted at the end of this
section. The offline suite (`tests/unit/google-business.test.ts`) injects a
fake fetch; no Google endpoint is called in tests.

### Owner connect, location picker and status — 2026-11-27

The connect slice is built behind `GOOGLE_REVIEW_SYNC=1` (unset means off), which
also requires the OAuth client above and `GOOGLE_TOKEN_KEY` (32 base64 bytes).
With the flag off the reviews card is hidden and every Google write fails closed
with `not_configured`. The flag is read at request time, so turning it off after
connecting leaves the owner able to disconnect: that path drops the local token
and revokes at Google best-effort only if a client can still be built.

`POST /api/businesses/[id]/google/connect` stores a single-use, SHA-256-hashed
state bound to both the signed-in owner and the business (10 minute TTL) and
returns the Google consent URL. `GET /api/google/callback` is public to the route
guard but requires the same signed-in owner, exchanges the code for a refresh
token and lists locations with `listLocations`. A refused consent is `denied`;
`missing_scope` and `missing_refresh_token` are short outcomes rather than
stored connections; zero locations is `no_locations`. One location connects
immediately. Several locations are held for 15 minutes in `google_pending_grants`
(encrypted token plus name/title/address only) and the browser is sent back to
the picker. The owner chooses one through `POST /api/businesses/[id]/google/location`,
matched against the stored list — a client-supplied name alone is never trusted —
and the chosen title is saved on `google_connections` for display.

Every write path (start, callback completion, location choice, and any later
manual sync) checks `entitlementsFor(ownerId).limits.reviewSync` and refuses a
free plan with `plan_required`; disconnect is always allowed. The limit still
reads as planned in the plan table (#218): it is enforced by this flow but not
sold as an included benefit yet. `GET /api/businesses/[id]/google/connection`
returns only status, saved title, last sync time/count and a sanitized error
code (`access_revoked`, `google_<status>` or `sync_failed`), which the UI turns
into plain sentences. Tokens, codes, state values and provider error text are
never returned, stored in plaintext or logged.

**Register both redirect URIs on the Google OAuth client** (they must match
exactly): `https://dev.praiseloop.ca/api/google/callback` for the dev tunnel and
`http://localhost:3000/api/google/callback` for local development. The default
is `${NEXTAUTH_URL}/api/google/callback`; `GOOGLE_BUSINESS_REDIRECT_URI` overrides
it. The worker schedule below is why the UI says reviews arrive within a few
hours. `tests/integration/google-connect.test.ts` covers the
flag, plan gate, state isolation, expiry, one/many/zero locations, the picker,
disconnect, cascade deletion and routes with an injected fake client; no Google
endpoint is called in tests.

### Worker review sync schedule — 2026-11-27

`lib/services/googleSync.ts` runs as `step("google_sync")` in `worker/index.ts`,
after the email tick. With `GOOGLE_REVIEW_SYNC` off it returns all-zero counts
without reading the database or building a client. A connection is due when it is
`active`, still holds a refresh token, and `coalesce(last_attempt_at, '-infinity')`
is older than `GOOGLE_SYNC_INTERVAL_HOURS` (default 6, clamped to 1–168, invalid
values use the default). A new connection starts with `last_attempt_at` NULL, so
it is due on the next tick; reconnecting clears the column for the same reason.

Before any provider call the worker claims each due row by setting
`last_attempt_at = now()` in an `UPDATE ... WHERE id IN (SELECT ... FOR UPDATE
SKIP LOCKED LIMIT n) RETURNING ...`, so two workers cannot sync one location and a
failure backs off for a whole interval instead of retrying every minute. It
processes at most `GOOGLE_SYNC_BATCH` connections per tick (default 3, positive
integers only), one at a time, through `syncReviews(client, businessId)` with the
live read-only client. The owner's plan is re-checked with `entitlementsFor` on
each claimed row: free and lapsed plans are counted as `skipped` and their
connection is left intact, never deleted. A thrown error for one connection is
counted as `failed` and cannot stop the rest of the batch. The tick returns only
counts (`due`, `synced`, `failed`, `revoked`, `skipped`, `imported`, `updated`),
which `logTick` records; no token, OAuth code, ciphertext, review text or Google
error message is logged. `tests/integration/google-sync-schedule.test.ts` covers the flag,
plan gate, interval and batch parsing, claiming and backoff, a throwing
connection, revocation and reconnect with an injected client and synthetic data.

**Owner live test — 2026-11-27:** the owner's live test on dev passed (1 location,
17 reviews imported, 0 errors; no review content recorded). Reconnect now clears the
old sync stats, and the dev seeder no longer creates a fake connection.

## Google Business Profile posts (#312) — checked 2026-11-29

Status: built and tested offline; **no live call or live post has been made**. The v4
`localPosts` create and get endpoints are live and the `business.manage` scope owners
already grant for review sync covers both. The client is in
`lib/integrations/googleBusiness.ts`, the "Post to Google" button, route
(`/api/drafts/google-post`) and worker step (`lib/services/googlePosts.ts`) are described
in [features.md](features.md#post-to-google-312). Nothing is offered while
`POSTING_MODE` is `off`.

### Official pages read (all fetched 2026-11-29)

- [Create local post](https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts/create)
  and [get local post](https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts/get).
- [LocalPost resource](https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts)
  (fields, `LocalPostState`, `LocalPostTopicType`, `MediaItem` link) and the
  [v4 RPC reference](https://developers.google.com/my-business/reference/rpc/google.mybusiness.v4).
- [Create Posts on Google](https://developers.google.com/my-business/content/posts-data)
  and [Upload media](https://developers.google.com/my-business/content/upload-photos).
- [Quota limits](https://developers.google.com/my-business/content/limits) and
  [FAQ](https://developers.google.com/my-business/content/faq),
  [change log](https://developers.google.com/my-business/content/change-log),
  [API policies](https://developers.google.com/my-business/content/policies).
- Help centre: [create & manage posts](https://support.google.com/business/answer/7662907),
  [posts content policy](https://support.google.com/business/answer/7213077),
  [photo guidelines](https://support.google.com/business/answer/6103862),
  [business-specific photos](https://support.google.com/business/answer/6123536),
  [tips for posting media to Maps](https://support.google.com/contributionpolicy/answer/7411351).

Three guessed URLs returned 404 and were not used:
`.../reference/rest/v4/LocalPost`, `.../content/local-posts`, `.../content/quotas`.
The resource and quota pages above replaced them.

### Endpoint, support and scope

- Create: `POST https://mybusiness.googleapis.com/v4/accounts/{accountId}/locations/{locationId}/localPosts`.
  Get state: `GET .../v4/{name=accounts/*/locations/*/localPosts/*}`. List, patch,
  delete and reportInsights also exist on the same resource.
- **Supported, not deprecated** as of v4.9 (change log 2026-10-09). Google added
  recurring-post support to local posts on 2026-04-07. The v4 deprecations are the
  old `accounts`/`admins` resources, the `GET_OFFER` action type and the
  `recurringInstanceTime` field; the Q&A API, retired 2025-11-03, is a different
  resource. The v1 APIs own accounts and locations, not posts.
- The create and get pages list both `plus.business.manage` and
  `https://www.googleapis.com/auth/business.manage`. The scope our #46 connect
  already requests is therefore sufficient; no new consent screen or scope is needed.

### Body, quota and state

- A standard "What's new" post needs `topicType: "STANDARD"` and a `summary`; our
  client sends one media item, `{ "mediaFormat": "PHOTO", "sourceUrl": "<https URL>" }`.
  `languageCode` is optional. `name`, `state` and `searchUrl` are output only.
  Local-post media accepts `sourceUrl` only: the byte-upload flow is for location
  media, not posts.
- **Summary limit: unconfirmed.** The reference describes `summary` as
  "Description/body of the local post" with no maximum, and the help pages above
  state none. A third-party character counter reports 1,500 but explicitly marks
  that figure unverified. The client enforces a conservative local guard of 1,500
  JS string units (`GOOGLE_LOCAL_POST_MAX_SUMMARY`) before any call; this is our
  choice, not a confirmed Google limit. The live test must settle it.
- **Quota: unconfirmed for local posts.** The usage-limits page gives no number for
  the v4 Google My Business API (it lists 300 QPM for several separate APIs, and
  per-day caps for some Business Information writes). Quota 0 means access has not
  been granted; a 429/`RESOURCE_EXHAUSTED` is how a limit is reported, and increases
  go through Google's request form. Our intended volume (a handful of approved
  posts a week) is far below any listed default, but do not hardcode a localPosts limit.
- `LocalPostState`: `LIVE` (published), `PROCESSING` (not yet shown), `REJECTED`
  (content-policy violation), plus `SCHEDULED` and `RECURRING`; an unspecified value
  also exists. Read it back with `GET` on the returned `name` (or with `list`). The
  help centre calls the same ideas Live / Pending / Not approved. A create response
  is not proof of publication: poll until the state settles.

### Images

- Developer docs require local-post media to come from a URL, and the RPC error
  codes include `PHOTO_FETCH_FAILED` and `PHOTO_UPLOAD_FAILED`, confirming Google
  fetches the `sourceUrl` itself. The examples use HTTPS URLs. An explicit
  "must be publicly fetchable" sentence was **not found** in the pages read; our
  client accepts only absolute HTTPS URLs with no credentials.
- Help-centre photo guidelines: **JPG or PNG, 10 KB–5 MB, at least 250×250**
  (720×720 recommended). These pages describe photos added to a Business Profile;
  they do not state that the same numbers govern a local post's `sourceUrl`, so the
  applicability of those exact limits to local posts is **unconfirmed**. No maximum
  dimension is stated there.
- Our renderer writes a deterministic 1080×1080 PNG. The Meta JPEG variant is also
  1080×1080 for a square input (fixed quality 90, 4:2:0), normally well under 5 MB.
  Both formats and the size therefore fit the published photo guidelines; 1080 is
  above the recommended 720 but below no published maximum. There is a moderation
  risk: the Maps media tips discourage collages, heavily edited images and
  superimposed text/borders, and our quote cards are text on a brand background.
- A narrowly scoped public URL already exists: `app/api/public-media/[name]/route.ts`
  serves a PNG or the JPEG variant with no session, keyed by a 256-bit token,
  `no-store`/`noindex`, only while a claim is awaiting submission or publication.
  `publicMediaUrl(token, "png" | "jpg")` in `lib/services/bufferPosting.ts` builds the
  absolute HTTPS URL. Google could fetch it; part 2 must use a fresh token for the
  Google post rather than assume the Meta/Buffer claim lifecycle fits, and revoke it
  when the post settles.

### Content policy relevant to us

- **Contact details:** posts with unverified phone numbers, email addresses or social
  handles may be removed. A `CALL` action button uses the profile's verified number.
  Our captions must not add an unlisted phone number.
- **Links:** only trusted sites; Google blocks malware, viruses, phishing and
  pornographic links. A button should lead to a page where the customer can finish
  the action. Our standard post sends no `callToAction`.
- **Quoting customer reviews:** no specific rule was found in the pages read
  (**unconfirmed**). The owner already decided on 2026-11-27 not to ask Google about
  reusing review text; the owner approves every post and is responsible for it.
- **Prohibited content:** respectful, family-friendly, no offensive or sexually
  explicit material, no auto-generated or distracting text, and no content about
  regulated goods (alcohol, tobacco, drugs, gambling, weapons, financial services,
  and so on). A violating post reaches `REJECTED`; the reason is not exposed by the
  API, so show a plain sentence, not provider text.
- Third-party API policy applies: only profiles the owner owns or manages, no
  automated use without the owner's specific consent, and the 30-day ceiling on
  storing API content. Plain owner-facing transparency and disconnect stay mandatory.

### Live test (owner, not run)

On dev: set `POSTING_MODE=live` (this also turns on Meta scheduling, which still posts only
what the owner schedules), then press "Post to Google" on one approved post. Record the
post name, final state and date, redacted. Check that the image was accepted and how long
`PROCESSING` lasted. Only after it passes, change the plan and account copy.

### Design (part 2, as built unless noted)

- **Where it appears:** an explicit "Post to Google" action on the approved draft
  card (web first, phone later), next to the existing share/Meta actions. Show it
  only when the business has an active Google connection with a chosen location and
  `entitlementsFor(ownerId).limits.automaticPosting` is true; free and lapsed plans
  see the existing plan line. Never auto-post: the owner's click is the approval.
- **Flow and status:** use a fresh tokenized public-media URL, call `createLocalPost`,
  persist the returned `name` and `searchUrl` on the claim through `providerDraftTransition`,
  then poll `getLocalPost` with bounded backoff (respecting 429 `Retry-After`) until
  `LIVE` or `REJECTED`. Show LIVE / PROCESSING / REJECTED as short sentences; never
  show a token, caption, review text or Google error message. A timeout after the
  create call is an unknown outcome for reconciliation, never a blind retry.
- **Live test:** owner-approved, on the owner's own verified location with a synthetic
  caption and the rendered image. Record only redacted evidence (post name, state,
  date). Keep the existing off/draft/live gate: `draft` preflights without a provider
  call, `live` posts, and Free is refused on every write path.

## Google Business Profile performance (#323) — checked 2026-11-30

Status: feasible. The Business Profile Performance API is a **separate API**
from the v4 API used for reviews (#46) and local posts (#312), but the same
`business.manage` grant covers it. An offline client
(`fetchDailyMetrics` in `lib/integrations/googleBusiness.ts`) is built and
tested with an injected fake fetch. **No UI, route, worker, migration, flag or
live call exists yet**, and nothing here authorises a provider call on an
owner's profile. Storage, scheduling and the Results card copy are part 2.

### Official pages read (all fetched 2026-11-30)

- [Business Profile Performance API overview](https://developers.google.com/my-business/reference/performance/rest)
  (service endpoint, discovery document, methods, "quota 0 means request access").
- [fetchMultiDailyMetricsTimeSeries](https://developers.google.com/my-business/reference/performance/rest/v1/locations/fetchMultiDailyMetricsTimeSeries)
  and [getDailyMetricsTimeSeries](https://developers.google.com/my-business/reference/performance/rest/v1/locations/getDailyMetricsTimeSeries).
- [DailyMetric](https://developers.google.com/my-business/reference/performance/rest/v1/DailyMetric),
  [DailyRange](https://developers.google.com/my-business/reference/performance/rest/v1/DailyRange),
  [Date](https://developers.google.com/my-business/reference/performance/rest/v1/Date)
  and [TimeSeries / DatedValue](https://developers.google.com/my-business/reference/performance/rest/v1/TimeSeries).
- [Monthly search keywords](https://developers.google.com/my-business/reference/performance/rest/v1/locations.searchkeywords.impressions.monthly/list)
  (recorded only; not built) and the [Performance change log](https://developers.google.com/my-business/content/performance/change-log).
- [Quota limits](https://developers.google.com/my-business/content/limits),
  [prerequisites](https://developers.google.com/my-business/content/prereqs),
  [basic setup](https://developers.google.com/my-business/content/basic-setup) and
  the [sunset / deprecation schedule](https://developers.google.com/my-business/content/sunset-dates).
- [reportInsights for local posts](https://developers.google.com/my-business/reference/rest/v4/accounts.locations.localPosts/reportInsights)
  and [v4 Metric](https://developers.google.com/my-business/reference/rest/v4/Metric).
- Help centre: [Understand your Business Profile performance & insights](https://support.google.com/business/answer/9918094).

These guessed URLs returned **404** and were not used:
`.../content/performance-api`, `.../reference/performance/rest/v1/`,
`.../reference/performance/rest/v1/locations/searchkeywords`,
`.../content/performance-data`, and several guessed `support.google.com/business/answer/1363915x`
pages. The reference pages above replaced them.

### Endpoint, request and response

- Base URL / service endpoint: `https://businessprofileperformance.googleapis.com`
  (discovery document at `/$discovery/rest?version=v1`). The method is
  `GET https://businessprofileperformance.googleapis.com/v1/{location=locations/*}:fetchMultiDailyMetricsTimeSeries`.
  The path parameter is documented as **`locations/{locationId}`**, where the
  id is an unobfuscated listing id — *not* `accounts/{a}/locations/{l}`. Our
  stored connection name therefore has the account prefix stripped before the
  call. The request body must be empty.
- [DailyRange](https://developers.google.com/my-business/reference/performance/rest/v1/DailyRange)
  has `startDate` and `endDate`, both inclusive. gRPC-transcoded query names in
  Google's own example are dotted and snake_case:
  `dailyRange.start_date.year=2026&dailyRange.start_date.month=11&dailyRange.start_date.day=20`
  and the matching `dailyRange.end_date.*`; each [Date](https://developers.google.com/my-business/reference/performance/rest/v1/Date)
  has integer `year` (1–9999), `month` (1–12) and `day` (1–31) fields.
- `dailyMetrics[]` is a repeated required enum query parameter. Google's
  example sends two `dailyMetrics=...` parameters, so **one request can carry
  all seven** metrics we need; our client does that.
- Response: `multiDailyMetricTimeSeries[]` → `dailyMetricTimeSeries[]` →
  `timeSeries.datedValues[]`. Each tuple has `dailyMetric`, an optional
  `dailySubEntityType` ("will not be present when breakdown does not exist")
  and `timeSeries`. A `DatedValue` has `date` (`{year, month, day}`) and a
  **`value` string that is absent when the value is zero**. An absent value is
  therefore a *reported zero*, not missing data; we return a 0 row for it. We
  skip tuples with a `dailySubEntityType` so a breakdown cannot double count,
  and ignore out-of-range dates.

### Metrics, scope, quota and delays

- The seven [DailyMetric](https://developers.google.com/my-business/reference/performance/rest/v1/DailyMetric)
  values we request are the four `BUSINESS_IMPRESSIONS_DESKTOP_MAPS`,
  `BUSINESS_IMPRESSIONS_DESKTOP_SEARCH`, `BUSINESS_IMPRESSIONS_MOBILE_MAPS`,
  `BUSINESS_IMPRESSIONS_MOBILE_SEARCH`, plus `CALL_CLICKS`, `WEBSITE_CLICKS`
  and `BUSINESS_DIRECTION_REQUESTS`. None is marked deprecated. `BUSINESS_BOOKINGS`
  and `BUSINESS_FOOD_MENU_CLICKS` also exist; `MESSAGING_CLICKS` was added on
  2026-10-14. `BUSINESS_CONVERSATIONS` was deprecated 2024-07-31 (removal
  2026-01-31) and `BUSINESS_FOOD_ORDERS` on 2025-10-22 (removal 2027-04-22),
  so neither is used.
- **Scope:** the method's own authorization section requires
  `https://www.googleapis.com/auth/business.manage` — the scope our #46
  connect already requests and the owner has granted. No new consent or scope
  is needed.
- **Separate enablement:** yes. The change log says "The Business Performance
  API will need to be enabled from the
  [GCP Console](https://console.cloud.google.com/apis/library/businessprofileperformance.googleapis.com).
  The OAuth scope remains the same." Basic setup's list of seven APIs does
  not include this one, so it is an extra enable step for the same approved
  Cloud project. Quota 0 after enabling means API access has not been granted;
  do not request a quota increase in that case, use the basic-access form.
- **Quota:** the limits page lists **300 QPM** for the Performance API with no
  separate QPD figure; exceeding it returns `429` (`RESOURCE_EXHAUSTED` for
  gRPC). Google recommends pacing requests evenly and exponential backoff with
  jitter. Our intended volume (one request per active paid connection per day)
  is far below this.
- **Reporting delay / history / maximum range: unconfirmed.** The API reference
  pages read state no number of days of lag, no history depth and no maximum
  range per request; only that `DailyRange` is inclusive. The help-centre
  performance page says the *searches* metric is updated at the start of each
  month and may take up to 5 days to show up (it describes the UI, not the
  API). The "Google reports these a few days late" wording planned for the
  Results card is a product choice, not a documented API SLA. Until the
  owner-approved live test settles it, the client uses a **local guard of 366
  days per request** (`GOOGLE_PERFORMANCE_MAX_RANGE_DAYS`), not a claimed
  Google limit; longer histories must be split into several requests.
- The monthly search keywords endpoint **exists**:
  `GET https://businessprofileperformance.googleapis.com/v1/{parent=locations/*}/searchkeywords/impressions/monthly`
  with `monthlyRange.start_month.*` / `end_month.*` (year and month only),
  `pageSize` (default and maximum 100) and `pageToken`, returning
  `searchKeywordsCounts[]` (`searchKeyword`, `insightsValue.value` or
  `.threshold`) plus `nextPageToken`. Recorded for later; **not built**.
- **Per-post metrics:** the expected answer holds for the current Performance
  API — its DailyMetric enum and methods are profile-level, with no post name
  parameter and no per-post metric. The v4
  `localPosts:reportInsights` endpoint still has a reference page, but the
  [deprecation schedule](https://developers.google.com/my-business/content/sunset-dates)
  lists it with support ended 2022-11-21 and **discontinued 2023-02-20, no
  replacement**, alongside the old `LOCAL_POST_VIEWS_SEARCH` and
  `LOCAL_POST_ACTIONS_CALL_TO_ACTION` metrics. The Performance change log also
  lists "Removal of `accounts.locations.localPosts.reportInsights`". So there
  is no supported way to attribute a daily number to one local post; the
  Results card may mark a date where posting to Google started, but must never
  claim a post caused a number.

### What is built (part 1)

`fetchDailyMetrics(accessToken, locationName, range)` on `GoogleBusinessClient`
uses the same fetch wrapper, 15-second timeout and short `GoogleApiError`
codes as the reviews and local-post calls, with an injected `fetchImpl` in
tests. It validates the location name, `YYYY-MM-DD` dates (real calendar days,
not timestamps), `start <= end`, the token and the local range guard **before
any network call** (`bad_location`, `bad_date`, `bad_range`, `range_too_long`,
`bad_access_token`), keeps 4xx/429/5xx as `google_http_<status>` with a parsed
`Retry-After`, and never logs tokens or provider error text. Exported constants
are `GOOGLE_PERFORMANCE_DAILY_METRICS`, `GOOGLE_PERFORMANCE_METRICS` and
`GOOGLE_PERFORMANCE_MAX_RANGE_DAYS`; rows are
`{ date: "YYYY-MM-DD", metric, value }` with `metric` one of `views` (the sum
of the four impressions metrics), `calls`, `websiteClicks`, `directions`.

A note for the consumer agent: the existing `refreshAccessToken` on this
client returns **`Promise<string>`** (a bare access token), not the
`{ accessToken: string }` shape the shared contract allows; adapt accordingly.
`tests/unit/google-business.test.ts` covers the exact URL and repeated/date
params, location normalisation, sums and reported zeros, ignored breakdown and
out-of-range values, 400/403/429/500/network codes, malformed responses and
input rejection with zero fetch calls. No test calls Google.

### Owner tasks

1. In the approved Google Cloud project, enable the **Business Profile
   Performance API** in the API Library (separate from the seven in basic
   setup) and confirm its quota is 300 QPM rather than 0. If it is 0, use the
   GBP basic-access form, not a quota increase request.
2. Run one owner-approved live test on dev for a verified paid-plan location,
   using the existing `business.manage` grant, and record only redacted
   evidence. Settle the unconfirmed delay/history/range observations then.
3. Part 2 still owes the table and migration, the worker step with `google_sync`-style
   backoff, the plan gate, and the Results card copy ("Google reports these a
   few days late") with no causal claim about a post.

## Apify Google reviews stopgap (#232) — accepted 2026-11-04

Status: built. One owner-approved live run on 2026-11-04, on the owner's own place with a
`maps.app.goo.gl` link and a cap of 5 reviews, went through the real client. It finished in under a
minute and cost about US$0.009. The URL, request and result fields all matched: 5 reviews came back
with `reviewId`, `stars`, `text`, `publishedAtDate` and `name`. 4 passed the row checks and 1 had no
text. That run didn't write to a database and didn't use the reviews page, so the full flow and
`reviewsStartDate` on later runs haven't been run live. Field names stay in
`lib/integrations/apifyReviews.ts`, so a correction is small if Apify changes them.

### Decision and risk

The owner chose this on 2026-11-04 and accepted the risk. Google Maps terms prohibit bulk
downloads of content, and Google's general terms list scraping as a reason it can suspend access,
so Google can block this at any time. This is a removable stopgap, not a substitute for official
Business Profile access (#46), and it must never be used on a business the owner does not run.

### Scope and safety

- `reviews.source` has a new value, `apify_google`, so these rows stay identifiable and cannot
  collide with official `google` rows. Migration `023_apify_reviews.sql` holds the change.
- The owner enters exactly one place ID, Google Maps place URL or `maps.app.goo.gl` short link.
  Search strings, directions and multiple places are refused. `apify_review_places` records that
  one place, who confirmed it is their own business and when.
- Each run is sent with `maxCrawledPlacesPerSearch: 1`, all enrichment off (`maxImages: 0`),
  `reviewsSort: "newest"`, and `reviewsStartDate` on later runs of the same place. `maxReviews`
  comes from the owner's effective plan (`APIFY_REVIEW_LIMIT_FREE` / `_PRO` / `_BUSINESS`, defaults
  5/10/15), so a lapsed paid plan gets the Free cap.
- `maxTotalChargeUsd` comes from `APIFY_MAX_CHARGE_USD` (default 0.50). One run per business every
  `APIFY_REVIEW_RUN_INTERVAL_HOURS` (default 24) on every plan, plus the daily owner counter
  (`owner_usage` kind `apify_reviews`). A failed or timed-out run can be retried. The checks and the
  start share a per-business lock, so two quick clicks can't start two paid runs. A start the
  provider refuses rolls back, leaving no daily count or stored place.
- No long request is held: the start stores Apify's run ID and status, and `GET
  /api/businesses/:id/apify-reviews` polls it. A `SUCCEEDED` dataset is imported through a
  conditional update, so two polls cannot import it twice. Reviews with no text are skipped.
- Dataset items are untrusted. They use the same row checks as CSV import
  (`lib/services/reviewValidation.ts`): integer 1–5 stars, text, a valid UTC date, bounded text and
  source ID. Rows store only the review text, stars, date, the source review ID and a short
  reviewer name (first name plus last initial, such as “Jane D.”; a single name stays as it is).
  The reviewer's ID, profile URL and photo, and the review URL, are discarded before storage.
- A row the database refuses is counted as a storage failure, and the rest of the run still imports.
- Apify's run ID stays on the server, because its run lookup needs no token.
- We only control what PraiseLoop stores. The full results, including reviewer data, stay in the
  run's dataset on the Apify account until Apify's retention removes them.

### The Places API is not a review source

Considered and rejected on 2026-11-04. Place Details returns at most five reviews, sorted by
relevance by default; the `newest` sort is documented only on the legacy API, which new projects
can no longer enable. Its [policies](https://developers.google.com/maps/documentation/places/web-service/policies)
exempt only the place ID from caching limits, and require author attribution, a link to each review
on Google Maps and Google Maps attribution wherever reviews are shown, which doesn't fit storing
reviews or posting them on a quote card. It also proves nothing about who owns the business. The
Maps Platform terms themselves couldn't be loaded, so check them before relying on this reading.

### Configuration and live API

Set on the web service, read at request time, never logged and never placed in a URL:

- `APIFY_TOKEN` — the owner's Apify token. Sent only as `Authorization: Bearer …`. Unset hides the
  feature and makes the POST fail closed with 503.
- `APIFY_REVIEW_LIMIT_FREE`, `APIFY_REVIEW_LIMIT_PRO`, `APIFY_REVIEW_LIMIT_BUSINESS`,
  `APIFY_REVIEW_RUN_INTERVAL_HOURS`, `APIFY_MAX_CHARGE_USD` — see above.

The live client uses the Apify REST API for actor `compass~crawler-google-places`:
`POST /v2/actors/compass~crawler-google-places/runs?maxTotalChargeUsd=…` with the JSON input,
`GET /v2/actor-runs/:runId`, and `GET /v2/datasets/:datasetId/items?clean=true&format=json`.
Run statuses `READY` and `RUNNING` (and the `-ING` wind-down states) are in progress; `SUCCEEDED`
imports; `FAILED`, `TIMED-OUT` and `ABORTED` fail without importing.

### When #46 lands

Official sync writes `source='google'` and owns its own `google_connections` row. These
`apify_google` rows remain separately identifiable, so they can be left for history, deleted, or
reconciled against the official import without touching official rows. Remove the Apify route,
UI, provider and token setting once the official path is live. No review text, real place link or
real business name is committed in tests or sample data.

## Google Takeout review import (#233) — format confirmed 2026-11-25

Status: built and **verified against a real export** on 2026-11-25. No Google API access, OAuth
grant, scraping or provider call is involved: the owner downloads their own Business
Profile data from Google Takeout and uploads the `reviews.json` file to the reviews
page or onboarding.

### What Takeout gives an owner

[Google Takeout](https://takeout.google.com) exports Business Profile data as JSON
only. The owner signs in as a profile owner or manager, deselects everything, selects
**Google Business Profile** and exports once. The archive is
`Takeout/Google Business Profile/account-<id>/location-<id>/reviews.json`, one file per
location that has reviews, beside `data.json`, `additionalData.json`, media and admin files
that the import ignores. An owner reached through a business group gets the group's
locations. Takeout does not include review photos. The separate **Maps** export contains
reviews the person wrote about other businesses, not reviews customers left for them.

### Confirmed file shape

Checked on a real export (19 reviews on one location, 1 on another); only the structure is
recorded here, never the content:

- Top level is an object, `{ "reviews": [ ... ] }`.
- Each review has `reviewer.displayName` (one to three words; no email or profile link
  appeared), `starRating` as `ONE`..`FIVE`, `createTime` and `updateTime` as
  `YYYY-MM-DDTHH:MM:SS.ffffffZ` (microseconds), and `name` as
  `accounts/<id>/locations/<id>/reviews/<id>`. There is **no** `reviewId` field; the parser
  uses `name` as the stable source ID.
- `comment` is **absent** on star-only reviews (2 of 19). These are counted as "without
  text" and skipped, not reported as invalid rows.
- `reviewReply` (`comment`, `updateTime`) appears on reviews the owner answered; it is
  ignored. No "(Translated by Google)" text appeared in this export.

The real file imported end to end on the dev stack (17 imported, 2 without text) and a
second upload of the same file imported 0 with 17 duplicates skipped.
`sample-data/takeout/reviews-real-shape.json` mirrors this structure with invented content.
The parser still accepts a top-level array, a `reviewData` array and alternate field names,
in case other exports differ.

### Scope and safety

- The server parses the uploaded file; there are no Google API calls and no new
  environment settings.
- Rows use `source='google_takeout'`, added by migration
  `029_google_takeout_reviews.sql`, so they stay separate from `manual`, official
  `google` and the Apify stopgap. Re-imports dedupe on the stable source review ID, or
  on a deterministic reviewer/date/text hash when the file has no ID.
- Validation and storage are shared with CSV import (`lib/services/reviewImport.ts`):
  integer 1–5 stars, text, a valid date, bounded text/source ID/URL. The same 1 MB
  and 1,000-row limits apply. Empty rows, rows without text (`skippedNoText`), invalid
  rows and storage failures are counted separately; only invalid rows are listed as
  problems.
- The file is untrusted. Unknown fields are ignored, and reviewer email, profile
  links, photos and owner replies are never stored.
- Tests use only synthetic data (`@example.invalid`): `tests/integration/takeout-import.test.ts`
  with `sample-data/takeout/reviews.json` (broad, forgiving variants) and
  `sample-data/takeout/reviews-real-shape.json` (the confirmed real structure). No real
  export or review content is committed.

### Verification (done)

The three pre-announcement checks passed on 2026-11-25: a real export imported end to end,
the shape above was confirmed (no parser change was needed; star-only reviews now count as
"without text" instead of invalid), and a re-upload added no rows. The feature can be
announced.

## Direct Instagram and Facebook publishing (#234) — checked 2026-11-05

Status: the feasibility gate passed (#244). The stub and its fake adapter are in
`lib/integrations/metaPublishing.ts`, the OAuth connect/disconnect backend is in
`lib/services/metaConnection.ts`, and worker publishing is in
`lib/services/postingWorker.ts` with the JPEG variant in `lib/services/imageRenderer.ts`.
The `/connections` setup screen is in `app/connections/page.tsx` with its pure rules in
`lib/meta/connectionsView.ts`, and the posting banner says automatic posting is
unavailable when the app is unconfigured (`lib/posting/setupBanner.ts`). Worker publishing and the screen are **built and tested with a fake
client only**. The **live Graph publishing client is built (2026-12-09)** and tested offline with an
injected fetch: exact endpoint URLs, form bodies, error mapping and id guards, all with no
network. **The first live Facebook Page post succeeded on dev on 2026-12-24** in Development mode
([results](#first-live-facebook-post--2026-12-24)); Instagram has not been tested live. Customers
still need Business Verification and App Review (#263), and the live client still fails closed with
`MetaAccessNotApproved` while the app credentials are missing. #234 stays open.
Everything below is from Meta's own documentation on 2026-11-05 (Graph API v27.0); vendor blogs
were not used.

### Decision

Use **Facebook Login for Business** for both Instagram and Facebook Page publishing, behind the
existing `SchedulerAdapter` interface (`lib/integrations/scheduler.ts`), with a fake adapter first.
The same login yields the Page, its Page access token and the linked Instagram professional account
in one `GET /me/accounts?fields=id,name,access_token,instagram_business_account` call, so one
Connect flow covers both targets.

Meta's overview says the **Instagram API with Unified Login** is recommended for new integrations,
and it is the better choice for an Instagram-only product. It is not chosen here because the
product must also publish to a Facebook Page: Facebook Login is the Page-linked setup, while
Unified Login and Instagram Login serve Instagram professional accounts without a Page. Do not
enable two login types: Meta's App Review page warns an app can use Facebook Login or Instagram
Login, not both.

### Connect (#234, built)

The backend and API exist, worker publishing is built (see below) and the `/connections` setup
screen is built; the live Graph clients are built (connect below, publishing in the next
section) but never called live. Without app credentials the screen shows a
"not available yet" state instead of a broken Connect button, so nothing calls Meta.

- **Routes.** `POST /api/meta/connect` (owner-wide) returns the Facebook Login URL.
  `GET /api/meta/callback` is public to the route guard but requires the signed-in owner.
  `GET`/`DELETE /api/meta/connection` return the Page list or remove the connection, and
  `GET`/`PUT`/`DELETE /api/businesses/:id/meta-target` read or choose one target.
- **State.** A 32-byte random state is stored only as its SHA-256 hash, expires after ten minutes,
  is single use, and is bound to the owner who started the flow. The callback also checks the
  browser's session, so a state alone cannot attach a victim's Meta account to an attacker's
  PraiseLoop account (login CSRF).
- **Tokens.** The callback exchanges the code for a short-lived User token, exchanges that for a
  ~60-day token, reads `/me/accounts`, and stores only each Page's token, encrypted with
  AES-256-GCM using `CREDENTIAL_ENCRYPTION_KEY`. The associated data is
  `meta:page:<owner>:<page-id>`, so a ciphertext cannot be replayed onto another owner or Page.
  The User token is discarded. A rejected Page token marks that Page `needs_reconnect`; the next
  connect replaces it.
- **Storage.** `meta_connections` (one per owner), `meta_pages` (one per Page, with the encrypted
  token, linked Instagram id and tasks) and `business_meta_targets` (one target per business:
  `instagram` or `facebook`). The tables are migration 026.
- **Reconnect.** Pages that Meta no longer returns are deleted, and their business selections
  cascade away. If a Page's linked Instagram account changes, an existing Instagram target is
  dropped instead of silently publishing to a different account. An empty Page list returns
  `no_pages` and leaves a previously working connection alone.
- **Selection.** A target must belong to the signed-in owner's business and connection, the Page
  must be able to create content (`CREATE_CONTENT`/`MANAGE` or the `PROFILE_PLUS_*` equivalents),
  and an Instagram target needs a linked professional account. Another owner's business or Page is
  a 404. Automatic posting is paid, so a Free or expired plan is refused at start, completion and
  selection.
- **Screen and tests.** The `/connections` page shows the Meta section: connect, connected,
  needs-reconnect, disconnect, and one target per business from the Page list. With no app
  credentials it shows "Not available yet" and points at the share sheet; it asks for no
  connection. A Page that cannot
  publish or needs reconnecting is shown disabled with the reason; an Instagram option appears only
  with a linked professional account. `tests/integration/meta-connect.test.ts` covers the state hash and single
  use, owner binding, the token exchanges with a fake Graph, encrypted storage and decryption, no
  tokens in views, target selection and isolation, reconnect shrinking, needs-reconnect, disconnect,
  cascades, pagination (and refusing a foreign paging URL), and the routes.
  `tests/unit/meta-connections-view.test.ts` covers the pure screen wording/state rules and
  `tests/browser/meta-connections.test.ts` walks the production build and asserts no request goes
  to Meta. No test can reach Meta, and the live connect/publish test has **not** been run.


- The owner needs an **Instagram professional account** (Business or Creator). Consumer accounts
  are not accessible through the Instagram API with Facebook Login at all.
- With Facebook Login, that account must be **connected to a Facebook Page**. The owner must be
  able to perform the `CREATE_CONTENT` or `MANAGE` task on the Page; the Page returns the tasks it
  grants, and the app refuses a Page that cannot create content.
- **Page Publishing Authorization (PPA)** may be required. Meta states there is no API to detect it,
  and publishing fails until the owner completes it in the Page settings; onboarding must tell
  owners to check this before connecting.
- A Page that requires **two-factor authentication** also requires the Facebook user to have
  completed 2FA.
- If the owner's Page role was granted through Business Manager, the content publishing guide says
  the app may additionally need `ads_management` or `ads_read`. That is a Meta requirement to
  confirm during App Review, not something PraiseLoop can infer.
- The owner creates the Meta app, the Business portfolio, the products, Business Verification and
  the App Review submission. Agents must not create accounts, accept terms or handle secrets.

### Permissions

Request only these, and say why in the submission:

| Permission | Used for |
| --- | --- |
| `instagram_basic` | Read the Instagram professional account profile and media |
| `instagram_content_publish` | Create the media container and publish it |
| `pages_show_list` | List the owner's Pages during Connect |
| `pages_read_engagement` | Read the Page and its linked Instagram account |
| `pages_manage_posts` | Publish the photo to the Facebook Page |

Not requested: `instagram_manage_comments`, `instagram_manage_insights`, `pages_manage_engagement`
and `publish_video`, because the first release only publishes a single image. Meta rejects
submissions that request permissions the app does not use.

### OAuth, tokens and refresh

- Facebook web login returns a short-lived **User access token** (Meta says about one to two hours).
  Exchange it server-side with the app secret for a **long-lived User access token** (about 60
  days). An expired token cannot be exchanged; the owner must sign in again.
- Call `GET /me/accounts?fields=id,name,access_token,instagram_business_account` with the long-lived
  User token. Each Page returns a **Page access token**. Meta says long-lived Page access tokens
  have **no expiration date** and are only invalidated under the conditions it documents.
- Store only the **encrypted Page token** and the Page/Instagram ids, using the existing
  `lib/integrations/credentials.ts` envelope. Discard the User token after Connect. This avoids a
  60-day refresh job; a rejected token marks the connection `needs_reconnect` and the owner
  reconnects.
- The documentation disagrees about the token for Instagram containers: the content publishing
  guide names a **Facebook Page access token**, while the IG User Media reference names a User
  access token. The live acceptance test must try the Page token first (the content publishing
  guide names it for this exact flow); if Meta rejects it, keep the long-lived User token as well
  and refresh by re-authenticating before it expires. Do not decide this from vendor posts.

### Media

- Meta fetches the image over plain HTTPS with no session, so it must be on a public server at
  publish time. PraiseLoop already has this: the unguessable, time-limited
  `/api/public-media/<token>` link created by `lib/services/postingWorker.ts` and revoked after the
  post. Reuse it; do not expose the owner-session `/api/media` route.
- **Instagram accepts JPEG only.** The current renderer writes a 1080×1080 **PNG**, and the public
  route serves `image/png`. The Meta path must produce a JPEG variant (sharp can convert without
  changing the layout) and serve it as `image/jpeg`. 1080×1080 is inside Meta's 4:5–1.91:1 range and
  below the 1440px maximum; the size limits are 8 MB, minimum width 320, sRGB. Extended JPEG
  formats (MPO/JPS) are not supported.
- Facebook Page photos also accept a public `url`, so the same hosted image works for both targets.
  A Page post attaches the photo with `POST /<page_id>/photos` (`url`, `caption`); the `message`
  parameter on this edge is deprecated. Text-only posts use `POST /<page_id>/feed`. Page photos
  accept JPEG, PNG and other common formats up to 10 MB, so JPEG is only mandatory for Instagram.
- Containers expire after 24 hours, and an Instagram account can create at most 400 containers in a
  rolling 24 hours.

### Publishing flow

Instagram: create a container with `POST /<IG_ID>/media` (`image_url`, `caption`), then publish it
with `POST /<IG_ID>/media_publish` (`creation_id`). The status can be polled at
`GET /<container-id>?fields=status_code`; Meta recommends once a minute for no more than five
minutes. A re-read of the published media id, not a local flag, is what proves publication.

Facebook Page: `POST /<page_id>/photos` with the public `url` and `caption`. The response includes
the photo id and the post id (`id`, `post_id`). The page post permalink is
`https://www.facebook.com/<post_id>`.

### Live publishing client built — 2026-12-09

`GraphMetaPublishingClient` in `lib/integrations/metaPublishing.ts` implements the same
`MetaPublishingClient` the fake satisfies, over the documented REST endpoints above, and
`liveMetaClient()` returns it whenever `metaGraphConfig()` sees `META_APP_ID`, `META_APP_SECRET`
and a redirect base — the same state the `/connections` screen treats as configured. Without
them every method still throws `MetaAccessNotApproved`, so nothing can mistake a missing
integration for a published post. The shared transport is `graphRequest` in
`lib/integrations/metaGraph.ts` (GET parameters in the query, POST parameters in the form body):
the Page token, the caption and the image URL never appear in a URL. Stored ids are validated as
Graph digit ids (a Page post id may carry one `_<digits>` part) before any network call, so a
crafted id cannot alter the request path.

Error mapping follows the worker's contract: code `190` is `MetaAuthError` (needs reconnect);
`429`/`4`/`17`/`32`/`80001`/`80002` are `MetaRateLimited` (a numeric `Retry-After` header is
honoured when present, otherwise the worker's bounded 60-second wait); other 4xx responses are
`MetaRejected`; and network failures, timeouts, 5xx and 2xx responses without the documented id
are `MetaAmbiguous` — never a fake refusal, and the caller never blindly resubmits.
`getContainerStatus` maps `IN_PROGRESS`/`FINISHED`/`ERROR`/`EXPIRED` and treats an unrecognized
value as still processing rather than risking a publish. A Page photo receipt prefers `post_id`
(the permalink `https://www.facebook.com/<post_id>`) and falls back to the photo id without
inventing a link. `getPostStatus` is kept working for a future reconcile step (no production
caller yet): Instagram media expose `permalink`, Page posts `permalink_url`/`is_published`, so it
tries the Instagram read first and falls back to the Page post fields on a field error.

Still unconfirmed after the Facebook test of 2026-12-24, which did not touch Instagram, and never
silently assumed by the code:

- Graph's `status_code` cannot distinguish a finished container from an already-published one
  (published containers also read `FINISHED`, so the client never reports `published` from a
  status read). The worker's resume therefore republishes the same container, relying on Meta's
  documented behaviour that republishing a container does not create a second post and returns
  the first post's id. A live Instagram test must confirm this.
- Whether Instagram container endpoints accept the Page token (sent first, per the content
  publishing guide) or require the long-lived User token.
- Which rate-limit shape these endpoints actually return (error codes versus 429).

`tests/unit/meta.test.ts` covers all of this against a scripted `fetch`: endpoint URLs, form bodies
without tokens in URLs, container create/status/publish, Page photo receipts with and without
`post_id`, the error table, id guards (no request for a crafted id), the post-status fallback,
`listPages` through the shared connect client, and the unconfigured fail-closed client. No test
can reach Meta.

### First live Facebook post — 2026-12-24

Owner-approved and supervised, on the dev stack with `POSTING_MODE=live`. The Meta app was
unpublished (Development mode) and the owner, who has a role on it, connected their own Page. The
post used the synthetic demo business.

**Confirmed live:**

- Connect: the dialog with the `scope` list (no `META_CONFIG_ID`), the callback, the token exchange
  and the Page list all work before Business Verification and App Review, for a user with a role on
  the app.
- `POST /<page_id>/photos` accepts the Page token and publishes the image with its caption. Meta
  fetched the `.jpg` public link once, through the existing Cloudflare rule. The worker settled the
  claim about four seconds after it started.
- The response carried `post_id`, so the receipt stored a `https://www.facebook.com/<post_id>` link.
  The image link was revoked after publishing.

**Found on the way:**

- The first attempt sent nothing: both compose files passed `META_*` to web but not to the worker,
  and the post was wrongly shown as "couldn't confirm". Fixed in #339.
- Facebook's dialog also asks about Instagram accounts, because the scope list includes the
  `instagram_*` permissions. With no Instagram account the owner cannot continue with "current
  accounts only"; only "all current and future" works. A Facebook-only customer will meet the same
  screen.
- Meta added `business_management` to the app by itself. PraiseLoop does not request it; review it
  before App Review.

**Not tested:** anything on Instagram, rate limits, token expiry or revocation, and a user without a
role on the app.

### Worker publishing (#234, built)

The worker is `lib/services/postingWorker.ts` (`postingTick`). The shared gate is
`POSTING_MODE` (`off` | `draft` | `live`, default `off`), read through `postingMode` in
`lib/services/postingGate.ts`; deployments that still set `BUFFER_POSTING_MODE` keep
their behaviour until they set the new name. `off` never calls any provider. `live`
publishes. Meta has no provider-side draft post type, so `draft` runs the preflight and records
`drafted`/`approved` without creating a container or publishing anything. Scheduling still fails
closed and nothing posts without an owner-confirmed slot.

**Provider choice.** Direct Meta publishing is the only automatic route after the 2026-11-27
removal. The provider is fixed when the owner schedules the post, on the claim row: a business
with a Meta target uses Meta, and a business without one fails with the existing
`no_channel`/connection message and never calls a provider. A claim still marked with the removed
provider fails visibly with `provider_removed`; migration 035 ends such claims at deploy time.
Changing the target after scheduling does not silently reroute the claim. This rule lives in
`selectPostingProvider`.

**Plan limit.** The `automaticPosting` limit from #216 is checked under the claim lock, so a Free
or expired owner fails closed with `plan_required` and no provider call.

**Idempotency and retries.** `posting_slot_claims` records `provider`, `provider_target`,
`container_id`, `idempotency_key`, `next_attempt_at` and `submit_attempts` (migration 028).
- Instagram is two calls: create a container, **commit its id**, then publish it. A crash between
  the steps leaves a `submitting` claim with the container id; the stale sweep requeues it and the
  next tick reads the container status, confirming a published container or publishing the same
  container. A lost publish response is therefore confirmed, not repeated.
- A duplicate job delivery cannot create a second post: the claim enters `submitting` before the
  first provider call and `SKIP LOCKED` plus the committed state allow only one worker.
- Facebook has no container/idempotency key. The worker records the local key before the call and
  treats a timeout after sending as `unknown`; it is never resubmitted.
- Rate limits (`80002`/`80001`) and transient create failures requeue with `next_attempt_at` and
  stop after five attempts (`rate_limited` or `retry_exhausted`). Creating a container is safe to
  retry because it publishes nothing.

**Owner-visible status.** The draft keeps the existing posting status fields and `draft_events`
rows. A rejected Page token marks that Page `needs_reconnect` once and the claim fails with
`needs_reconnect`; it is not retried. Permanent failures use a short code (`rejected`,
`page_cannot_publish`, `instagram_unavailable`, `container_unavailable`, `caption_too_long`,
`too_many_hashtags`); the approval card turns it into a sentence (never a stack trace or token).
`app/api/drafts` exposes `posting_provider` so the card shows provider-neutral copy.

**Caption limits.** Instagram captions are limited to **2,200 characters and 30 hashtags**;
Facebook Page post text to **63,206 characters**. Over-limit posts are refused with the codes
above before any provider call. Nothing is silently truncated mid-word.

**JPEG variant.** `renderJpegVariant` flattens the stored 1080×1080 PNG on white, centre-crops an
out-of-range frame into Instagram's 4:5–1.91:1 range, and encodes JPEG at fixed quality 90 with
4:2:0 chroma subsampling. `ensureDraftJpeg` stores it content-addressed as
`draft-<id>-<sha256(jpeg)>.jpg`; the same PNG always yields byte-identical JPEG and the 8 MB limit
is enforced. The tokenized public route serves it at
`/api/public-media/<token>.jpg` as `image/jpeg`; the PNG stays at `.png`.

**Tests.** `tests/integration/meta-publish.test.ts` (fake Meta client, DB-backed) covers connect-state,
Instagram and Facebook success, permanent failure, revoked token/reconnect without a loop, rate
limit and bounded retry, a crash between container and publish (and after publish), duplicate
delivery, another owner's Page, Free plan, `off`, `draft`, legacy claims, a removed-provider claim,
caption limits, the public route, and JPEG determinism/crop/size. `tests/unit/meta.test.ts` covers the client
contract, including container idempotency. No test can reach Meta.

### Rate limits

- Instagram Platform calls count against an app-and-app-user pair: `4800 × impressions` in a rolling
  24 hours, with error `80002`.
- Pages API calls made with a Page token count against `4800 × engaged users` in a rolling 24 hours,
  with error `80001`.
- Publishing has a separate cap. The content publishing guide says 100 API-published posts per 24
  hours; the `content_publishing_limit` reference says `quota_total` is currently **50** per 86,400
  seconds. Treat 50 as the real ceiling and check `GET /<IG_ID>/content_publishing_limit` before a
  batch. PraiseLoop's paid limit is 5 posts a week per business, so this is not close to binding.
- Rate-limit errors must not be retried blindly; surface the wait and let the existing posting state
  machine retry without double-posting.

### App Review and timing

The Facebook-only submission draft, recording plan and current blockers are in
[meta-app-review.md](meta-app-review.md).

Serving owners outside the tester's Business requires **Advanced Access**, which requires **App
Review** and **Business Verification**. The path:

1. Create a Business-type Meta app and add **Facebook Login for Business**, **Instagram → API setup
   with Facebook login**, and Webhooks.
2. Add the production OAuth redirect URI and a privacy-policy URL, app icon (1024×1024), category
   and business email.
3. Connect the app to a verified Business; complete Business Verification in Business Manager.
4. Request Advanced Access for each permission, with a written use case and a screencast showing
   the owner granting it and the app publishing. At least one successful API call per permission
   must be logged within 30 days of submission.
5. Answer the data-handling questions and submit. Meta's submission guide says a decision should
   arrive **within a week**; Business Verification has no published turnaround. Budget weeks in
   total and keep the app in Development mode until approval.
6. After approval, switch the app to Live. Advanced Access apps also face **Ongoing Review**, an
   annual **Data Use Checkup**, and a rule that a permission unused for 90 days must be regranted.

### Facebook Pages: same flow?

Yes, with Facebook Login for Business. One login returns the Page id, Page token and
`instagram_business_account` id. Page publishing then uses the Page token and `pages_manage_posts`;
Instagram publishing uses the same app/user pair and the IG business account id. Unified Login and
Instagram Login do not cover Facebook Pages, which is the reason this integration uses Facebook
Login rather than Meta's newer recommendation.

### Risks and open questions

- PPA and 2FA can block publishing with no API signal; onboarding must explain both.
- The Page-token-versus-User-token ambiguity above can only be settled by the owner-approved live
  test.
- Instagram accepts only JPEG while the renderer writes PNG; the JPEG variant must keep the image
  deterministic and content-addressed.
- The Business Manager Page-role case may drag in `ads_management`/`ads_read`; confirm with App
  Review rather than requesting them up front.
- Meta can change versions, limits and review rules. Re-check this page before the live test.
- Nothing here authorises a live post: the existing off/draft/live gate, owner approval and the
  `automaticPosting` plan limit must still apply, and the first live run is a draft/test post on the
  owner's own account.

### Owner setup list

1. Create the Meta Business-type app and add the three products above. If using a Facebook Login
   for Business configuration for `META_CONFIG_ID`, choose a **User access token** configuration,
   not a system-user one, and include the five permissions.
2. Set the OAuth redirect URI to the production callback.
3. Connect the app to a verified Business and complete Business Verification.
4. Submit App Review for the five permissions with screencasts.
5. Prepare one Page with a linked Instagram professional account, complete PPA/2FA, and confirm
   the owner can create content on the Page.
6. Set `META_APP_ID`, `META_APP_SECRET`, `CREDENTIAL_ENCRYPTION_KEY` and either `NEXTAUTH_URL` or
   `META_REDIRECT_URI` through deployment secrets, on **both** web and worker; never commit them. `META_CONFIG_ID` is optional
   (it replaces the scope list with the permissions in a Login for Business configuration), and
   `META_GRAPH_VERSION` defaults to `v27.0`.
7. The connect backend, live Graph publishing client, worker publishing and setup screen are
   built. The development-mode live test (#263 step 5) passed for a Facebook Page on 2026-12-24
   ([results](#first-live-facebook-post--2026-12-24)); the Instagram half still needs a linked
   professional account.

### Sources

All fetched 2026-11-05:

- [Instagram Platform overview](https://developers.facebook.com/documentation/instagram-platform/overview)
- [Instagram API with Facebook Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login)
- [Facebook Login for Business — Instagram API](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login/business-login-for-instagram)
- [Content Publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing)
- [IG User Media reference](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media)
- [IG User Content Publishing Limit](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/content_publishing_limit)
- [App Review for Instagram API](https://developers.facebook.com/documentation/instagram-platform/app-review)
- [App Review process](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review)
- [App Review submission walkthrough](https://developers.facebook.com/documentation/resp-plat-initiatives/individual-processes/app-review/submission-guide)
- [Business Verification](https://developers.facebook.com/documentation/development/release/business-verification)
- [Access Tokens for Meta Technologies](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens)
- [Long-lived access tokens](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived)
- [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business)
- [Pages API — Posts](https://developers.facebook.com/documentation/pages-api/posts)
- [Page Photos reference](https://developers.facebook.com/docs/graph-api/reference/page/photos/)
- [Permissions Reference](https://developers.facebook.com/documentation/development/permissions)
- [Graph API rate limits](https://developers.facebook.com/docs/graph-api/overview/rate-limiting)
