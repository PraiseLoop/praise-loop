# Features

How each shipped feature works, how to verify it and how to roll it back. Owner sign-in and access rules are in [auth.md](auth.md); provider integrations are in [integrations.md](integrations.md).

## Onboarding: resumable first drafts (#30)

Run migrations through 011, configure owner login ([auth.md](auth.md)), and start the durable
worker/Redis ([Durable weekly generation](#durable-weekly-generation-43)). Signing in with no business opens `/onboarding`, a
four-step wizard (brand → reviews → making posts → first posts) that resumes where
you left off. “+ Add a business” in the sidebar opens `/onboarding?new=1`, which
starts a fresh setup with its own idempotency key. No Google connection, billing,
automatic approval or publishing is required. The final step offers an optional
“Connect Instagram or Facebook” link to `/connections`; onboarding finishes without
it and approved posts wait in the approval queue.

1. Sign in, enter business name (1–120 characters), IANA timezone, colors and tone.
   Optional PNG/JPEG/WebP logo is validated before saving (256 KB / 4 MP); remote
   URLs/SVG/animation are rejected. Synthetic preview reuses the shared renderer and designs.
2. Import a CSV or download the synthetic sample. Inspect persisted totals/bounded
   row errors. Duplicate imports are safe. Add more reviews if there are fewer than
   three eligible 4–5 star, 30+ character, suitable reviews after curation.
3. Explicitly queue up to three drafts (default weekly target three). Existing jobs
   and onboarding share the same weekly budget. Poll persisted state; auto-retries
   retain successful stages. Exhausted jobs offer bounded owner retry; fix branding
   on the Brand page before retrying rendering failures. A pending, running or
   auto-retrying job that holds for two minutes (`STUCK_JOB_MS`) shows a “taking
   longer than usual” notice and a “Carry on to This week” link, because the worker
   may be paused; the job keeps its place and nothing posts without approval.
   Back and Save & exit sit in the step 3 footer beside the waiting message, and
   Save & exit opens the approval queue instead of resuming the wizard.
4. Open the actual owner-protected images and captions. “Usable previews” appears
   only after each image loads. Review in approval selects the saved business;
   the owner decides what to edit/approve. A card explains that owners post approved drafts
   from the share sheet; automatic posting is not available yet (#263), so onboarding asks for
   no connection.

Saved steps resume from owner-scoped database records and the business URL. A
sessionStorage UUID only deduplicates initial business creation; no review text,
logo or form content is stored there. Concurrent retries with the same owner/key
return the existing business. Unsaved initial form fields and file selections must
be entered again after reload. Expired sessions clear the wizard's loaded data.
Public sample CSV ships in the web image; private/generated media is excluded from
Docker build context and still requires owner-authorized image access.

### Actual timed evidence (2026-10-15)

Chromium production-server walkthrough: **5.46–5.70 seconds**, synthetic session and
injected caption provider, real Postgres and Sharp rendering. Included malformed
CSV, an insufficient first review, duplicate setup requests, reload/resume,
provider failure/recovery, adding reviews, and three 1080px previews. This is an
AUTOMATED synthetic timing, not a human/live-provider result or product SLA.
Live OAuth/provider latency and a human manual timing are not verified here.

Reproduce after build with `TEST_DATABASE_URL=... npm run test:browser -- onboarding`.
Requires Chromium (CHROMIUM_PATH). The test invokes the real worker handler with
fixture captions and the real renderer; BullMQ delivery is covered separately.
`TEST_DATABASE_URL=... npm test` also verifies setup idempotency, owner isolation,
logo/timezone validation and database resume. No paid calls occur in ordinary tests.

Owner manual timing: start when business setup opens after sign-in; stop only when
all three image/caption previews visibly load. Record provider mode, failures,
review availability and elapsed time; do not substitute synthetic seconds for this
measurement. Retry/reload must retain the same business/import/job counts. Document
live results separately when owner credentials and a permitted setup are available.
Rollback: stop writes, retain onboarding keys and all existing business/review/job
records. No data is deleted by migration 011.

CI now supplies disposable Postgres/Redis services and installs matching Playwright
Chromium so database and all four browser/HTTP flows run instead of being skipped.

Resume without an explicit business ID prefers the latest saved onboarding business, falling back to the latest owned legacy business. An explicit owned business ID selects another business. Progress shows the newest five drafts, so old archived attempts do not permanently hide newer previews.

## Durable weekly generation (#43)

Run `npm ci`, `npm run db:migrate` (008), configure `REDIS_URL`, and run `npm run worker`.
Compose wires Redis into the worker. BullMQ 6 with ioredis handles durable delivery; Postgres
is the authoritative outbox/claim/quota store, so lost Redis deliveries are rebuilt.
The worker scans every 60s (minimum configurable 5s), not five new drafts per tick.
Only owned businesses participate, and after a downgrade only those within the plan's business
allowance generate; the extra ones are paused (#217). The Brand page (Posts per week) exposes weekly
target 1–5, default 3; changes apply to the next Monday-based business-local generation period.

A business-row transaction reserves review/draft jobs and counts all initial drafts
against the same period budget. Up to five pending/running/retrying jobs per business
bound backlog across rollover. Historical duplicates and their relationships remain
intact, but new canonical review→draft mappings are unique. Existing incomplete
current-period drafts are adopted instead of replaced. `generation_periods` persists
allocated/completed counts and quota_met/reviews_exhausted/backlog_full/queued reasons.

Claims have 90s renewable leases, three automatic attempts, 30s/60s backoff and
sanitized error codes. Caption calls time out at <=30s. Persisted caption/image
stages are reused after failures/restarts; a crash after a provider accepted a call
but before local persistence can require another call. Attempts and per-owner daily
counters bound that exposure; exactly-once paid calls are not promised.

Captions are limited to 200 characters. The prompt asks for 180 or less. A caption
that still comes back too long gets one extra provider call asking for a shorter
rewrite of just those captions. If that fails or is still too long, it ends on the
last full sentence (or whole word) that fits, never mid-word or mid-hashtag and
without a trailing "...". At most five hashtags are kept.

`GET /api/generation?businessId=...` exposes only owner-authorized state. Existing
quote selection POST now queues generation (202), never a second synchronous AI
pipeline. `POST /api/generation/retry` takes draftPostId, only retries an exhausted
failed job, and permits at most two owner-triggered retries. Successful drafts stay
in draft status and require human approval. Do not manually reset a job's counters.

Validate with `TEST_DATABASE_URL=... TEST_REDIS_URL=redis://localhost:56379 npm test`.
Tests use isolated Postgres schemas and a uniquely named Redis queue; fake-provider
calls verify quota rollover, concurrent claims, lost Redis delivery, crashed leases,
retained stages, bounded retries and redaction. No provider key is used. Redis/db
access needs to remain internal; the public worker has no authentication bypass.
Rollback: stop the worker before reverting, retain new job/period tables and draft
reference annotations. Do not run the former unbounded timer-loop worker on live data.

Invalid legacy business timezones produce `invalid_timezone` without reserving jobs; correct the IANA timezone in business settings to resume. Compose always uses the Redis service hostname, independently of host `.env` URLs.

## Timezone-aware posting slots (#28)

Run migration 010, configure owner login ([auth.md](auth.md)), and ensure the durable worker/Redis is running ([Durable weekly generation](#durable-weekly-generation-43)). The Schedule page (`/schedule`) shows the PostingSlots component for the business selected in the app shell.

### Flow

1. Owner sets weekly posting slots (weekday + local time) on the Schedule page. Times are stored in business timezone.
2. On confirm, the system proposes the next 5 available UTC slots (skipping occupied) using business timezone with correct DST resolution.
3. Each selected approved draft gets a durable `queued` claim on a specific UTC instant and becomes `scheduled`, with the provider fixed on the claim. **Nothing is sent to any provider at this point.** The business needs a Meta Page/Instagram target; without one the assignment is refused.
4. When the time comes the worker sends the post to Meta ([Direct Meta publishing](#direct-meta-publishing-234)). Only a verified provider result makes the draft `published`.
5. Before that time the owner can cancel (`POST /api/posting-slots/cancel`), which frees the slot and returns the draft to `approved`.

### DST handling

- `localSlotInstant` searches forward up to 24h for the next valid local minute.
- Nonexistent minutes (spring forward) resolve to the next valid minute.
- Repeated minutes (fall back) use the earliest UTC instant.
- Verified by `tests/integration/posting-slots.test.ts` for America/New_York, Australia/Lord_Howe.

### Acceptance

- `proposeSlots` returns future UTC instants matching the configured weekdays/times.
- `assignSlots` enforces ownership, draft completeness (caption + available image), version match, and slot availability.
- Concurrent assignment to the same slot is prevented by unique claim.
- With `POSTING_MODE=off` (the default) assigning returns 503 and nothing is persisted.
- A Free or expired plan is refused with 403 and nothing is persisted; an expired plan reads as Free.
- A missing channel, a needs-reconnect connection or a personal Instagram channel is refused with a plain reason.
- A reserved slot makes no network call; only the worker talks to Meta.

### Tests

- Integration: `tests/integration/posting-slots.test.ts` - DST/rollover, ownership, concurrency, the off gate, channel rules, cancel (no network)
- Browser: `tests/browser/slots.test.ts` - Chromium flow: schedule edit, confirm, provider failure, browser/business timezone persistence, branding logo upload/remove
- Run with `npm run test:integration -- posting-slots` and `npm run test:browser -- slots`

### Boundaries

- No automatic scheduling; owner explicitly confirms each batch.
- Posting requires `POSTING_MODE` to be `draft` or `live` (see below). Without it, assign returns 503.
- A post can be cancelled only while it is still `queued`. Once it has been handed to a provider, manage it there.
- Maximum 5 slots per weekly batch (MVP limit).

### Rollback

Stop writes, retain `posting_slot_claims` and `businesses.posting_slots`. Migration 010 is additive.

## Direct Meta publishing (#234)

The same worker and gate can publish an approved, scheduled post straight to the Instagram
professional account or Facebook Page the owner selected, the only automatic route left after the
2026-11-27 removal. The Connect backend,
encrypted Page token, one target per business and the `/connections` setup screen are described in
[integrations.md](integrations.md#direct-instagram-and-facebook-publishing-234--checked-2026-11-05).
The live Graph client is **built** (`lib/integrations/metaPublishing.ts`, tested offline with an
injected fetch) and fails closed with `MetaAccessNotApproved` while the app credentials are
missing. One supervised Facebook Page post was published live from dev on 2026-12-24; Instagram is
untested live, and customers need Business Verification and App Review first (#263).
With no app credentials the posting banner says automatic posting is unavailable and points
at the phone share sheet rather than asking for a connection.

- **Gate and plan.** `POSTING_MODE` is the shared gate (`off`/`draft`/`live`, default `off`);
  `BUFFER_POSTING_MODE` is read only as a fallback for existing deployments. Scheduling and the worker check
  `automaticPosting`, so Free and expired owners are refused with no provider call. `off` makes no
  provider call. Meta has no draft post type, so in `draft` mode the preflight runs but no container
  is created and nothing is published; the draft returns to `approved` and the claim is `drafted`.
- **Provider choice.** Direct Meta publishing is the only automatic route. The provider is written
  on the claim when the owner schedules, so later changes do not reroute a confirmed post; a
  business without a target fails closed. The rule is in `lib/services/postingGate.ts`.
- **Instagram.** Create a media container, commit its id to the claim, then publish. If the worker
  dies between those steps, the next tick reads the container status: a published container is
  confirmed, a finished one is published with the same id, and an in-progress one is polled later.
  A crash after publish but before recording the receipt is confirmed, never published again.
- **Facebook Page.** One `photos` call. Meta offers no idempotency key, so an ambiguous outcome is
  `unknown` and never resubmitted; the owner resolves it from Instagram or Facebook.
- **Retries and errors.** Rate limits (`80002`/`80001`) and transient create errors requeue with a
  backoff and stop after five attempts. A rejected Page token fails visibly once, with no retry loop,
  and marks that Page `needs_reconnect` only if it still holds the token that failed, so a reconnect
  made while the request was in flight is left alone. Permanent failures have short codes that the approval card
  turns into sentences: `rejected`, `page_cannot_publish`, `instagram_unavailable`,
  `container_unavailable`, `caption_too_long`, `too_many_hashtags`, `rate_limited`,
  `retry_exhausted`. Every transition still writes one `draft_events` row.
- **Media.** The stored original stays PNG. `renderJpegVariant`/`ensureDraftJpeg` derive a
  deterministic, content-addressed JPEG (fixed quality/chroma, flattened on white, centre-cropped
  into 4:5–1.91:1, under 8 MB). The tokenized public route serves it at
  `/api/public-media/<token>.jpg` as `image/jpeg`, and `.png` still serves the original.
- **Captions.** Instagram: 2,200 characters and 30 hashtags. Facebook: 63,206 characters. An
  over-limit post is refused with an owner-readable reason; nothing is silently cut.
- **Tests.** `tests/integration/meta-publish.test.ts` (DB-backed, fake Meta client) and
  `tests/unit/meta.test.ts` (client contract) cover the state machine, retries, crash recovery,
  duplicate delivery, plan and ownership refusals, gate modes, provider choice, token-aware
  needs-reconnect and the JPEG variant. No test can reach Meta.
- **Roll back** by setting `POSTING_MODE=off`; queued Meta posts wait and then become `missed`.
  A business without a Meta target cannot schedule a post.

### The Schedule page shows what is lined up (#206)

A post that holds a slot (queued, being sent, sent and waiting, or unconfirmed) stays on the Schedule page as
a filled tile at its time, with the quote and its real posting status; the tile has Cancel while it is still
queued, and the two "did it go out?" buttons when it is unconfirmed. Open times are listed beside the filled
ones. Finished results (posted, test mode, not posted) appear under "Recently sent". The page
refreshes every 5 seconds because the worker moves posts along on its own. The rules live in
`lib/posting/lineup.ts`; the status wording is shared with the Approval cards (`postingView`).

### Upcoming / Past (#330)

Schedule opens with a two-button **Upcoming / Past** switch (`role="tablist"`, 44px
taps, Upcoming default). Upcoming keeps the posting banner, posting slots and the
**Scheduled** posts that used to sit at the bottom of This Week. Past holds the
**Posted** and **Skipped** posts, newest first, as compact rows with an image
thumbnail, quote, date and status badge; a skipped row keeps the existing
"Bring it back" action through `/api/drafts/status` with the post's current
`version`, so no lifecycle rule changes. The view is linkable as `?view=past` and
survives Back. There is no separate History tab. On phones Brand is reached from the
profile menu rather than the four-tab bar. `tests/browser/schedule-past.test.ts`
walks the switch, the link, the restore action and the phone layout.

### How to roll back

Set `POSTING_MODE=off` and redeploy; queued posts wait and are marked `missed` after 2 hours.
**Roll back with the gate, not the image.** The migration only adds columns and widens a check, but the
previous image predates the new claim states: its slot assignment would leave claims it cannot clean up,
and a claim blocks editing its draft. If an older image must run, delete the `queued` claims and set
those drafts back to `approved` first.

### The "is posting set up?" banner (#205)

The Approval and Schedule pages ask `GET /api/businesses/<id>/posting-setup` (database only, never calls a
provider) and show one banner for the business: automatic posting unavailable (the posting gate is off, or no
Meta app is configured; both read the same because the owner can't change either), no posting connection yet, needs reconnecting, no target chosen, or a
Facebook Page that cannot publish. The state uses the same `selectPostingProvider` helper the worker
uses, so the banner cannot disagree with who would receive a post. When unavailable it offers
no connection and says to use Post on each card (the share sheet on a phone, save image and copy
caption on a computer). Each fixable state links to Connections. In `draft`
mode a ready business says it is a test (nothing is published); in `live` mode a ready business shows
nothing. The wording lives in `lib/posting/setupBanner.ts`.

### Not built yet

- The phone app shows nothing about posting yet. On the web the approval cards show the status, let the
  owner cancel a queued post, and let them say whether an `unknown` post went out (recorded as
  owner-reported, never as verified). Still, keep `draft` mode to one supervised test until a real
  Meta round trip has been seen.
- Instagram **Creator** accounts need a linked professional account on the chosen Page; this is only
  verified by a live Instagram test, which has not been run (#263).
- Channels saved before migration 021 have no recorded type and are refused until chosen again.

## Meta publishing setup and direct publishing (#234)

The OAuth connect/disconnect backend for direct Instagram and Facebook Page publishing exists, and
worker publishing is built and tested with a fake client. The setup screen is built on `/connections`;
Buffer was removed on 2026-11-27. The live Graph client is built, and the owner-approved live
connect and publish test **passed for a Facebook Page on 2026-12-24**
([results](integrations.md#first-live-facebook-post--2026-12-24)). Instagram is untested live, and
offering this to customers needs Business Verification and App Review (#263). No Meta request is possible in tests or
browser fixtures.
The feasibility findings, permissions, token lifetimes and owner setup are in
[integrations.md](integrations.md#direct-instagram-and-facebook-publishing-234--checked-2026-11-05);
the decision is in [decisions.md](decisions.md).

- **Connect.** `POST /api/meta/connect` (owner-wide) stores a hashed, ten-minute, single-use state
  bound to the owner and returns the Facebook Login URL. `GET /api/meta/callback` is public to the
  route guard but still needs the same owner's session, which prevents login CSRF. The callback
  exchanges the code for a short-lived User token, then a ~60-day token, and reads
  `/me/accounts?fields=id,name,access_token,instagram_business_account,tasks`.
- **Storage.** Migration 026 adds `meta_connections`, `meta_pages` and `business_meta_targets`.
  Only each Page's long-lived token is stored, encrypted with `CREDENTIAL_ENCRYPTION_KEY` and
  bound to the owner and Page; the User token is discarded. `GET /api/meta/connection` returns the
  Page list without tokens, and `DELETE` removes the connection and cascades its Pages and
  selections.
- **Selection.** `GET`/`PUT`/`DELETE /api/businesses/:id/meta-target` picks one target per business,
  `instagram` or `facebook`. The server re-checks the business and Page ownership, the Page's
  create-content task, and a linked Instagram account for an Instagram target. Selecting a Page
  that belongs to another owner, or a business the caller does not own, is a 404. Automatic
  posting stays paid: a Free or expired plan is refused at start, completion and selection.
- **Reconnect.** Pages Meta no longer returns are deleted and their selections cascade away. A
  changed linked Instagram account drops an existing Instagram target rather than publishing to a
  different account. A reconnect that returns no Pages reports `no_pages` and leaves a working
  connection alone. A rejected Page token marks that Page `needs_reconnect` only if it still holds
  the token that failed, so a reconnect during the request is not overwritten.
- **Setup screen (`/connections`).** The page shows the Meta section. When the server
  has no `META_APP_ID`/`META_APP_SECRET`/encryption key it shows an honest "Not available yet" state
  with no Connect button (fail closed). Otherwise it offers Connect through the existing
  `POST /api/meta/connect`, shows `needs_reconnect` from the connection status, and after connecting
  lists Facebook Pages and linked Instagram accounts. Each business chooses exactly one target with
  the existing `GET`/`PUT`/`DELETE /api/businesses/:id/meta-target` routes; an Instagram option
  appears only for a Page with a linked account, and a Page that cannot publish or needs reconnecting
  stays listed but disabled with the reason. Disconnect asks inline and removes the stored access.
  Callback outcomes (`connected`, `no_pages`, `denied`, `expired`, `failed`, `not_configured`,
  `plan_required`) are shown once from `/connections?meta=<code>` and removed from the address bar.
  The wording and state rules live in `lib/meta/connectionsView.ts`.
- **Live test:** connect and one Facebook Page post passed on dev on 2026-12-24. An Instagram post
  has not been tested, and customers need Business Verification and App Review (#263). The live Graph client, the worker publishing
  path (see below), the setup screen and the callback landing are all built.
- **Tests:** `tests/unit/meta-connections-view.test.ts` covers the pure screen states and wording;
  `tests/browser/meta-connections.test.ts` walks the production build with synthetic data, the
  not-available state, target selection, reconnect and disconnect, and asserts no request goes to
  Meta. Neither test can reach Meta.
- **Backend tests.** `tests/integration/meta-connect.test.ts` runs against a disposable database and a fake
  Graph client: state hashing and single use, owner binding, encrypted storage and decryption, no
  tokens in views, target selection and owner isolation, reconnect shrinking, needs-reconnect,
  disconnect and cascades, pagination and refusing a foreign paging URL, plus the routes.
  `tests/unit/meta.test.ts` covers the stub/fake publishing adapter; `tests/integration/meta-publish.test.ts`
  covers the worker. All are in `npm test`; no test can reach Meta.
- **Rollback:** stop calling the routes and leave the tables in place. Disconnecting deletes only
  PraiseLoop's stored Meta tokens. Removing the app in Facebook settings is the owner's side. The
  live connect/publish test has **not** been run.

## Quote-card rendering

Quote-card rendering uses Sharp/Pango measured wrapping with Bricolage Grotesque, loaded
from `assets/fonts` (SIL OFL, licence alongside), on a 1080px canvas with 80px safe margins
and automatic black/white contrast. Four designs exist, all using the same brand colours,
logo and free watermark:

- **Classic** (`quote-card-v1`, the frozen original): rating stars top left and the business
  name top right as a small brand header, the verbatim quote in the middle, the reviewer's
  name as the signature bottom left, logo bottom right.
- **Spotlight** (`quote-card-v2`): a centred poster with the logo top left, business name and
  stars centred above the quote, and the reviewer centred below it.
- **Split** (`quote-card-v3`): the quote in the brand colour above a secondary-colour footer
  holding the business name, reviewer and logo.
- **Framed** (`quote-card-v4`): an editorial column with the reviewer at the top, a narrower
  quote in the middle and the business name along the bottom inside a thin secondary frame.

A review with no reviewer name has no signature: the business name is never used as one.
Quotes shrink through the sizes each design allows and are rejected verbatim if they still
do not fit, never truncated. The Polished (`premium`) tone sets the quote in DejaVu Serif.
Supply optional logos as PNG/JPEG/WebP base64 data URLs (256 KB, 4 MP maximum); remote
URLs/SVG/animation are rejected without network requests. Manual and worker generation use
the same design, tone, colours and logo. Regenerate explicitly after brand changes.
`IMAGE_EVIDENCE_DIR=/tmp/evidence npm test` saves synthetic PNGs.

Quote rendering falls back to DejaVu and Noto core/CJK fonts in both runtime images, including for Chinese, Japanese, Korean and other supported Unicode scripts. Host installations must install the same font packages before rendering.
Template settings: Brand (`/brand`) → Quote-card design → Quote text size → live
preview → Save changes. Free keeps Classic; Pro and Business include all four designs.
Settings live in `businesses.brand_colors` with data-preserving defaults in migration
005; run `npm run db:migrate`. The server checks the effective plan on both business
creation and the brand save, and refuses a design the plan does not include. After a
downgrade the saved choice is kept, but new images fall back to Classic until the plan
allows it again. Color controls choose readable black/white text automatically. Saving
settings never changes existing draft images; explicitly regenerate and review a new
image. `TEST_DATABASE_URL=postgres://... npm test` also verifies real Postgres migration
preservation and settings round-trip in a disposable schema.

## Brand voice (#97)

A Pro owner can learn a short voice profile from one public page on their own
website, then edit or reset it. Captions use the profile when it exists; without
one the prompt falls back to the tone setting exactly as before.

- **Learn:** `POST /api/businesses/[id]/brand-voice` with `{ "url": "https://..." }`.
  The server reads one page, asks the existing caption provider (OpenAI or
  OpenRouter) for 3–5 sentences plus up to five example phrases, and stores at
  most 900 characters in `businesses.brand_voice` with the source URL and
  updated time. It counts as one `generation` call against the owner's daily AI
  limit, and a failure stores nothing and returns a plain error. The page text and
  profile are never logged.
- **Edit/reset:** `PUT` with `{ "voice": "..." }` trims and caps the text at 1,200
  characters; `DELETE` clears the profile and source URL so captions use the tone
  setting again. All three routes are inside `ownerRoute`, so another owner's
  business is a 404.
- **Bounded fetch:** only `http`/`https`; the host must resolve only to public
  addresses; no URL credentials; at most 3 redirects, each staying on the same
  host or its `www.` variant; 5 second timeout; 512 KB of body; only
  `text/html` or `text/plain`; at most 6,000 characters of readable text. The
  full SSRF rules are in [architecture.md](architecture.md#security--privacy).
- **Free owners:** the Brand page says brand voice is a Pro feature and links to
  the plan page; the API refuses before fetching or calling the provider.
- **Demo:** `npm run dev:seed` gives the Pro Copper Kettle Café business a sample
  profile; the Free business keeps the tone fallback.
- **Rollback:** stop calling the route and clear the three columns if needed. The
  migration is additive and old code ignores them.

## Fetch Google reviews through Apify (#232)

A removable stopgap until official sync (#46). When `APIFY_TOKEN` is set, the reviews page shows a
form where an owner pastes one Google Maps link or place ID for their business, confirms it's their
own, and starts a fetch. The page polls until it finishes and shows what was imported.

- **Limits:** reviews per fetch come from `APIFY_REVIEW_LIMIT_FREE`, `_PRO` and `_BUSINESS`
  (defaults 5, 10 and 15). One fetch per business per `APIFY_REVIEW_RUN_INTERVAL_HOURS` (default 24),
  with a spend cap of `APIFY_MAX_CHARGE_USD` per run (default 0.50).
- **Stored:** review text, stars, date, the source review ID and a short reviewer name such as
  "Jane D.". The rows use `source='apify_google'`.
- **Risk:** Google's terms prohibit bulk downloads, and the owner accepted that. See
  [integrations.md](integrations.md) for the decision, the risk and the live-run status.
- **Tests:** `tests/integration/apify-reviews.test.ts`, using a fake adapter and synthetic data.
- **Rollback:** unset `APIFY_TOKEN` to hide it. Migration 023 only adds, so it can stay in place.

## Google Business Profile sync (#46)

When the operator turns on `GOOGLE_REVIEW_SYNC`, a paid owner sees a "Google
Business Profile" card on `/reviews`. Connecting opens Google's consent screen;
the owner must be signed in as the same PraiseLoop owner who started it. If the
account has one location it is connected straight away; with several, the card
lists their titles and addresses and the owner picks one. The card then shows the
chosen location, when reviews were last synced and how many came in, or "Not
synced yet. Reviews arrive within a few hours." A readable line explains a
revoked or failed sync, and Disconnect removes our copy of the token.

- **Availability:** the card is hidden unless the flag and OAuth config are
  present. Free plans see a short plan-required line linking to `/plans`; every
  connect, callback and location write is refused on the server with
  `plan_required`. Disconnect always works, including after the flag is turned
  off.
- **Status:** only short codes are stored (`access_revoked`, `google_<status>`,
  `sync_failed`); no token, OAuth code, state or Google error text is returned.
- **Schedule:** the worker syncs a due connection every six hours by default
  (`GOOGLE_SYNC_INTERVAL_HOURS`, 1–168), up to three connections per tick
  (`GOOGLE_SYNC_BATCH`). A new or reconnected location is due on the next tick;
  a failure sets `last_attempt_at` and is not retried until the interval passes.
  Paid plans only: a lapsed or free plan is skipped without deleting the
  connection. Nothing is ever posted automatically.
- **Tests:** `tests/integration/google-connect.test.ts` and
  `tests/integration/google-sync-schedule.test.ts`, with injected fake Google clients and
  synthetic data; no live endpoint is called.
- **Rollback:** unset `GOOGLE_REVIEW_SYNC` to hide the card, fail writes closed
  and stop the worker tick; migrations 033 and 034 only add tables/columns, so
  they can stay.

## CSV review import

CSV imports are limited to 1 MB / 1000 logical rows; quoted multiline cells are
supported. Optional `source_review_id` and `source_url` preserve manual-source
provenance. Reimports use a database-unique per-business/source ID, or a normalized
(rating/text/author/UTC millisecond date) fingerprint. Fingerprints cannot identify
edited reviews without stable IDs. Original text is retained. Migration 006 keeps
all historical duplicates and draft references, marks extra rows `duplicate_of`,
and prevents those rows entering new quote selection. UI reports imported,
duplicate, empty, invalid and storage-failed rows, with at most 20 redacted errors.
Ownership enforcement is supplied by #42 before any customer exposure.

Before customer access, configure owner login and explicitly claim any legacy data as described in [auth.md](auth.md).

## Google Takeout review import (#233)

Owners can import their own Business Profile reviews from a Google Takeout
export, with no Google API approval and no scraping. The reviews page and
onboarding show a second file picker next to the CSV import, and nothing calls
Google.

- **Export steps:** open [Google Takeout](https://takeout.google.com) signed in
  as the profile owner, choose **Deselect all**, select **Business Profile**,
  export once, download the archive, then open
  `Google Business Profile/account-.../location-.../reviews.json`. Takeout only
  covers profiles the account owns or manages. The Maps export is different: it
  holds reviews the person wrote about other businesses.
- **Format confirmed (2026-11-25):** a real export imported end to end and re-imported
  with no new rows. Real files are `{ "reviews": [...] }` with no `reviewId` (the
  `name` path is the ID), microsecond timestamps, and no `comment` on star-only
  reviews. See [integrations.md](integrations.md#google-takeout-review-import-233--format-confirmed-2026-11-25).
- **Accepted shape:** a top-level JSON array, or an object with a `reviews`
  array (also `reviewData`). Each review may use `reviewer.displayName`,
  `starRating` (`ONE`..`FIVE` or a number), `comment`/`text`,
  `createTime`/`updateTime`, and `reviewId` or the `name` resource path. Unknown
  fields are ignored, including reviewer email, profile links, photos and
  replies.
- **Import:** rows take the same validation and storage path as CSV import and
  are stored with `source='google_takeout'`. A stable `reviewId` (or `name`)
  makes a re-import a duplicate; a review without either gets a deterministic
  hash of reviewer, date and text (rating excluded, so an edited rating still
  matches). Limits match
  the CSV import: 1 MB and 1,000 rows. Empty rows, rows without text
  (`skippedNoText`, e.g. star-only Google reviews), invalid rows and storage
  failures are counted separately; only invalid and failed rows are listed, with at
  most 20 redacted errors. The import summary shows "N without text" neutrally.
- **Tests:** `tests/integration/takeout-import.test.ts`, the synthetic fixtures at
  `sample-data/takeout/reviews.json` and `reviews-real-shape.json`, the authorization check for another
  owner's business, and the onboarding browser walkthrough.
- **Rollback:** hide the second picker and remove the route. Migration 029 only
  widens the `reviews.source` check, so existing `google_takeout` rows can stay.

## Approval

Approval supports inline caption edits, per-item bulk approval, archive, and persisted
job retries. Every draft mutation requires its current `version`; refresh on 409.
Approval requires nonempty caption and a decoded, available 1080px PNG. Edits and
regeneration clear approval; scheduled/published items require provider operations.
Migration 009 adds archived status, revisions and append-only actor/time/reason events.
Migration 013 adds owner-reported `shared` (only from `approved`, with `shared_at`
and an `owner_shared` audit event). It is shown as "Shared by you", never as a
verified publication, and is read-only; undo back to approved is a follow-up.
Generated PNGs now use immutable content hashes; historical images remain compatible.
The **This Week** page (/approval) now answers only "what needs me now" (#330). After
the posting banner and one compact results line ("This month: N posted · N new
reviews · N views on Google" with **See results →**, Google omitted when not
connected), it groups the drafts that still need the owner into numbered sections in
the order they act: Needs your OK (ready drafts, with **Approve all** in that section's
header), Ready to post (approved, with the Post button), Needs attention (failed, with
Try again) and Being made. Empty sections are hidden. Scheduled posts moved to
Schedule → Upcoming; Posted and Skipped moved to Schedule → Past; the full Results
card moved to /results. Cards use a responsive one/two/three-column grid on
phone/tablet/desktop with square images and 44px tap targets; the page title, empty
states and plan notes are unchanged.
After building, run `TEST_DATABASE_URL=... npm run test:browser -- approval`
with Chromium installed (`CHROMIUM_PATH` defaults to /usr/bin/chromium). Uses synthetic
sessions and fixtures only, with no external AI/social calls. Rollback requires
stopping writes first; retain audit events, revision columns, and immutable media.

## Results page (#322, #323, #330)

The **Results** page (/results) holds the full Results card for the current business.
This Week keeps only a one-line summary linking here. The own numbers come from data
PraiseLoop already stores — no invented metrics (nothing about time saved or impact).
Google's own numbers appear in their own section when the owner has connected a paid
profile; otherwise the page keeps the own numbers and, while `GOOGLE_PERFORMANCE_SYNC`
is on, invites the owner to connect Google on the Reviews page. With the switch off
there is no invitation, because connecting would not show any numbers. No connection
is faked in the demo seed.

- **Period switch:** This month (default), Last month and All time (since the
  business was created). Every count and month boundary uses the business's timezone;
  Last month ends at the start of the current local month, and All time starts at the
  business's `created_at`.
- **Posts:** made (drafts created, duplicates excluded), approved (distinct drafts
  with an append-only transition to `approved` in the period) and posted. "Posted"
  counts only drafts the owner confirmed as `shared` (with `shared_at`) plus drafts
  automatically published (`sent` claims with `sent_at`, for if that ever ships);
  an archived or failed draft is never counted as posted, and each draft counts once.
- **Reviews:** new reviews by `reviewed_at` (any source), and the average rating up
  to the period end. The "from → to" trend appears only when there are at least three
  reviews both before the period and by its end; otherwise only the current average
  shows, and a business with no reviews shows none.
- **Reviews turned into posts:** distinct reviews quoted by drafts posted in the
  period. Deleted reviews (whose draft keeps its post) are not counted.
- **On Google (#323, #330):** one large **daily bar chart**, with four tab buttons
  (Profile views, Website clicks, Directions, Calls) showing each metric's period
  total. The selected tab (`role="tab"`/`aria-selected`) drives the chart; the chart
  has a `role="img"` text alternative naming the metric, total, date span and the
  posting dots. The API returns one stored row per day plus the days a post went out
  (`postedDays`, from owner-reported `shared_at` or a `sent` claim); a small marigold
  dot under a bar marks a day you posted, with a "Days you posted" legend. The note
  reads "Google reports these a day or two late (latest: <date>)". These are
  profile-level numbers from Google's Business Profile Performance API, stored per
  business and calendar day by the worker (`google_daily_metrics`); they are never
  phrased as caused by a post. The section is absent — not zeroed — when
  `GOOGLE_PERFORMANCE_SYNC` is off, the owner is on Free or lapsed, there is no active
  Google connection, or no day has been fetched yet. The switch needs
  `GOOGLE_REVIEW_SYNC` as well, because the Performance API may have to be enabled in
  our Cloud project first.
- A business with nothing yet shows a plain "Your results will show up here once
  you post" instead of zeros; the "On Google" chart can still appear for a connected
  business. All figures come from `GET /api/results?businessId=&period=`, which is
  business-scoped and owner-checked like the other read routes; the counting and the
  daily series live in `lib/services/results.ts`. The own figures are one row; the
  metric tabs are four columns on desktop and two on a phone (360/390px), and the
  chart scrolls horizontally only when a long history has more days than fit. A
  tracked link (#324) is a later addition; a monthly email can reuse these numbers.

Tests: `tests/integration/results.test.ts` covers period boundaries (including DST), each
status once, archived/failed claims and shares, deleted rows, another owner's
business, empty businesses, rating trends, the Google block (null cases, sums and
month boundaries), the daily series and posting days; `tests/integration/google-performance.test.ts`
covers the worker claim, batch, backfill/overlap, upsert and revocation with an
injected client; `tests/browser/results.test.ts` checks the rendered card, the
metric switch and chart, the period switch and phone layout; the dev seed test
asserts demo businesses have non-empty results. Rollback: remove the /results page,
the chart and the two extra fields on the API; the seeds deliberately contain no
Google connection or metrics.

## Posting from the web approval queue (#274)

An approved draft on the web approval queue can be posted from a browser without
the phone app or a Meta integration. The rules mirror the phone
share flow (#87); the pure module is `lib/posting/webShare.ts` and the card wiring
is in `app/approval/PostCard.tsx`.

- **Phone share sheet.** When `navigator.canShare({ files })` is true, the card
  prefetches the owner-protected PNG from `/api/media/<name>` as it renders, then
  **Post** copies the caption and calls `navigator.share({ files })` directly from
  the click. The prefetch matters: iOS Safari rejects a share made after a long
  await because the tap's user activation has expired. The hint says "Caption
  copied — paste it in Instagram" because Instagram ignores caption text from
  another app; the browser sends the image only.
- **Desktop (#311).** A computer is a fine pointer with no touch points; if either
  signal is missing, the phone flow wins. The card skips the share sheet even when
  file sharing is supported (the macOS system menu has no Instagram or Facebook
  target). Its one primary button, **Save image & copy caption**, downloads the PNG,
  copies the caption and shows "Image saved and caption copied. Post it in Meta
  Business Suite or on instagram.com." with links to
  https://business.facebook.com/ and https://www.instagram.com/. Both open in a
  new tab with `rel=noreferrer`. Meta has no URL that opens a prefilled post, so
  the owner does the last step.
- **Fallback.** On a phone or tablet without file sharing, the card shows
  **Download image**, **Copy caption** and **Mark as posted** instead. The fallback
  uses the same owner-protected media route; nothing is made public.
- **Confirm.** After the sheet closes or the desktop save+copy finishes, the owner
  answers "Did you post it?". Yes
  sends the card's `version` to the existing `POST /api/drafts/status` with
  `status: "shared"`; a 409 reloads the queue with the existing "changed
  somewhere else" message. No records nothing, and a dismissed sheet (`AbortError`)
  returns to idle without asking. Posting is never inferred from the share result;
  the server keeps `shared` as owner-reported (`owner_shared` audit event), never
  verified.
- **Tests.** `tests/unit/web-share.test.ts` covers the device choice (including
  unsure signals), supported and unsupported sharing, the desktop download/copy
  and their failures, image-load and clipboard failures, a cancelled share,
  yes/no, the fallback actions and a version conflict.
  `tests/browser/web-share.test.ts` walks the phone fallback in Chromium, then
  a desktop context where file sharing is available: it checks no share sheet
  opens, the image downloads, the caption reaches the clipboard, the links and
  question appear, and "Yes, I posted it" records the database and audit event.
  No external provider is called.
- **Manual check still pending:** posting on iPhone Safari and Android Chrome
  with Instagram and Facebook installed, recording what each app does with the
  image and caption. Mark it not run until the owner does it.
- **Rollback:** remove the share panel from the card and the two test suites. No
  schema or route change is involved; the `shared` status predates this feature.

## Plans and entitlements (#94)

An owner's effective plan is `free` (the default), `pro` or `business`. The
manual grant lives in `owner_plans` with its source (`manual` or `store`) and
optional expiry; provider subscriptions live separately in `owner_subscriptions`
(#219). The owner reads the highest active grant across both, and the reported
source names the grant that won (`manual`, `store`, `stripe` or `default`).
`owner_plan_events` is an append-only audit trail of every change; provider events
never write `owner_plans`. Every owned business inherits the owner's plan, which
is what lets the plan limit "more than one business".

| Limit | Free | Pro | Business |
|---|---|---|---|
| Drafts per business per week | 1 | 5 | 5 |
| Quote-card designs | 1 (Classic) | 4 | 4 |
| Image watermark | Yes | No | No |
| Automatic posting (planned, #263) | No | Yes | Yes |
| Google review sync | No | Yes | Yes |
| AI review replies | No | Planned | Planned |
| Brand voice from your website | No | Yes | Yes |
| Owned businesses | 1 | 1 | 5 |

Only limits with a feature behind them are sold as included (#218). The four
quote-card designs and Google review sync are shipped and `templates` and
`reviewSync` are compared on the plan page, account page and phone. `aiReplies`
stays in `PLAN_LIMITS` for a later feature and reads as planned, never included.
The #46 connect flow and worker schedule check `reviewSync` on every path; #96
has no shipped flow yet.

The limits live in `lib/services/entitlements.ts` and are enforced on the server:

- `requestGeneration` caps the business's configured `weekly_target` inside the
  same business lock that reserves the weekly quota, including for a period
  created under an older plan.
- After a downgrade nothing is deleted. `businessAllowance` in
  `lib/services/entitlements.ts` orders the owner's businesses by `created_at`
  then `id`; only the oldest ones within `limits.businesses` stay active. The
  same check runs inside `requestGeneration`'s transaction and business lock, so
  a paused business creates no drafts, no `generation_periods` row and reserves
  no quota, and returns `business_paused`. Existing drafts of a paused business
  stay visible and can still be approved. `GET /api/entitlements` adds an
  optional `paused` flag to each usage entry; the account page and This Week show
  the pause with a link to the plans page, and the phone explains it with no upgrade
  prompt or link (see `docs/billing.md`). Upgrading raises the limit
  and resumes the paused businesses on the next request. A picker for which
  business stays active is a possible follow-up (#217).
- The worker and the manual render route pass the free-plan watermark into the
  deterministic renderer. It is drawn in the bottom safe margin, so it never
  covers the quote, reviewer, business name or logo, and a plan change produces
  a new content-addressed image.
- **Automatic posting** is the paid limit `automaticPosting` (`false` on Free,
  `true` on Pro and Business). The server reads the effective plan through
  `entitlementsFor`, so an expired plan counts as Free. It is enforced when
  starting or completing a Meta connection
  or Meta target, confirming a post for a slot, and again in the worker
  immediately before it sends. A post already queued when a plan lapses is not sent and not
  resubmitted: it ends `error`/`failed` with the `plan_required` reason, and the
  approval card and schedule explain why. Free owners keep the phone share sheet
  and image download, and approval is required on every plan.
- Business creation and the brand save check the saved design against the
  effective plan's `templates` allowance; the save keeps an unchanged design from
  before a downgrade but refuses choosing a new one the plan does not include.
  The renderer also falls back to Classic for a saved design the effective plan
  no longer allows, without changing the saved choice or any existing image.
- `POST /api/businesses` serializes creation per owner with an advisory lock and
  refuses a new business past the limit. A repeated `onboardingKey` still returns
  the original business, so a retried onboarding request cannot be blocked or
  duplicated.
- `GET /api/entitlements` is owner-authenticated, read-only and returns the
  effective plan and limits, plus `usage`: one entry per owned business with this
  week's allocated drafts against the effective cap (the owner's weekly target
  limited by the plan), whether the quota is met, whether the business is paused
  over the plan's business limit, and when the week resets
  (`resetsOn` is the next Monday in the business's timezone, `resetsAt` that
  instant). Usage reads `generation_periods` and `generationWeek`, so it never
  disagrees with what the generator enforces. `expired` is true when a stored
  Pro or Business plan has lapsed and is read as Free, and `expiredPlan` names
  the stored plan for the expiry copy. No route lets an owner change their plan
  to a paid tier without paying: checkout and the customer portal go through
  Stripe and the webhook is the only writer (#223).

### Plan page and limit messages (#133)

Plans are published: Pro is CA$29.99 a month, plus tax; Business pricing is still
open (#222), so its card says "Contact us for pricing" and has no upgrade button.
A Free owner sees **Upgrade to Pro** on `/account`, which confirms a fresh code
with `StepUpCodeForm`, then opens Stripe Checkout. An owner whose plan came from
Stripe sees **Manage subscription**, which opens the customer portal. The success
redirect grants nothing; only the verified webhook changes the plan. The page
shows a short "confirming" notice and reloads only while the plan is still Free;
a paid plan shows "Your Pro plan is active.", and after the last reload a Free
plan shows "This is taking longer than usual" instead of waiting forever. The
notice reflects the server's plan, so a cancellation or downgrade never shows
"confirming", and the page removes `checkout` from the URL once the notice is
final so a reload cannot bring it back. The plan card states where the plan came
from and its paid-through date once, with a separate note only when a stored
plan has lapsed.

- **Plan page** (`/account`, reached from the profile menu; #150): the plan, where it came from
  (default, manual, store or web subscription), its expiry, what it includes (posts per week,
  quote-card designs, watermark, automatic posting, review sync, AI replies, businesses) and
  per-business usage such as "1 of 1 post this week" with the reset date. Google
  review sync reads as included on paid plans; AI replies read as planned (#218).
- **Expired Pro or Business** reads as Free with a note saying when that plan expired.
- **This Week** says "You've reached this week's limit" and names the plan
  limit, instead of "All caught up", when the weekly quota is used up. It
  distinguishes a plan-capped target from a quota the owner set themselves.
- **Brand settings** shows the plan's weekly allowance beside "Posts per week",
  and says how many will be made when the target is higher.
- **Phone app**: the queue screen shows the same limit message; the plan details
  themselves moved to the Profile screen (#151) and read the same endpoint. The
  phone shows status only: no upgrade prompt and no link to web checkout, because
  Apple's rules outside the US do not allow it until store purchases exist (#95).
  Wording lives in `lib/ownerPlanDisplay.ts` (web) and
  `mobile/src/queue/planSummary.ts` (phone) and both are covered by tests.
  An installed app accepts any non-empty plan name the server sends, so a new
  tier cannot break it; a plan it does not recognise keeps the server's name
  instead of reading as Free (#214).
- Onboarding does not yet mention the limit; that is a follow-up.

Expired Pro or Business falls back to Free at read time without deleting the stored plan, so
a renewal restores it. Operators can still set plans with:

```sh
npm run plan:set -- owner@example.com pro --reason "Pilot upgrade"
npm run plan:set -- --business 42 pro --expires 2027-01-01
```

Those need `ts-node`, which production images leave out. On a deployed stack, run the compiled
script in the worker with the same arguments:

```sh
docker compose exec worker node dist-worker/scripts/set-plan.js owner@example.com pro --reason "Pilot upgrade"
```

The script resolves an email or business to the owner and records the actor,
reason and expiry in `owner_plan_events`. Stripe purchases use the same
subscription tables from the verified webhook (#223). Migration 012 is additive;
rollback can leave the plan tables in place while reverting the checks.

### Web checkout, webhook and portal (#223)

`POST /api/billing/checkout` creates a Stripe Checkout session after
`requireRecentStepUp`; the client sends only a plan key and the server picks the
price. A plan with no configured price is a `400`, an owner with a live Stripe
subscription is a `409` pointed at the portal, and missing config is a `503`.
`automatic_tax[enabled]=true` shows tax at checkout. `POST /api/billing/portal`
looks up the stored customer id and returns Stripe's portal URL for card changes
or cancellation.

`app/api/billing/webhook/route.ts` is public and verifies the Stripe signature on
the raw body before parsing. It handles checkout, subscription created/updated/
deleted, invoice paid/failed/succeeded and `charge.refunded`, always re-reads the
subscription from Stripe, and applies it through `applyBillingEvent`. A refund is
acknowledged and does not cancel a subscription. Unknown owners write nothing; a
still-billable subscription for a deleted owner is cancelled at Stripe so a late
checkout cannot keep charging. Repeat cancels and a missing subscription are
success. The three-day `past_due` grace lives in `PAST_DUE_GRACE_PERIOD_MS`.
`customer_id` is stored by migration 027 and never cleared by an event that omits
it. The full fixtures are in `tests/integration/stripe-billing.test.ts`; a Stripe test-mode
run with a test card has **not** been run because the webhook secret is not
configured.

### Public plans page (#134)

`/plans` is public: a signed-out visitor sees the Free, Pro and Business cards, what
differs (posts each week per business, watermark, automatic posting, Google review sync, AI replies, brand
voice, businesses) and a "Continue with Google" call to action. Pro shows
CA$29.99 a month plus tax and an **Upgrade to Pro** button; Business says
"Contact us for pricing" and has no button because #222 is open. The landing
page links to it from the header and the call to action, and also offers an
"Email me a sign-in code" option (#157) for owners without Google. When the server
has Microsoft credentials, the landing page adds "Continue with Microsoft" too
(#158), and when all four Apple web values are set it adds "Continue with Apple"
(#92); each button is hidden otherwise. `AppShell`
treats `/plans` as a bare route, like `/` and onboarding, so the signed-out
sign-in wall does not hide it.

- The comparison is worded in `lib/planComparison.ts` and rendered from
  `PLAN_LIMITS` in `lib/services/entitlements.ts`; the page keeps no copy of the
  numbers. `tests/unit/plans.test.ts` fails when a limit changes, when a new limit
  is not classified as shipped, planned or unlisted, or when a limit without a
  feature is advertised as available.
- Prices come from `PLAN_PRICING`, recorded in `docs/decisions.md` in the same
  change. The test fails if a pricing decision is recorded without prices, if a
  price appears before the decision, or if the Pro price differs. Business has no
  number until #222.
- Wording is honest about what ships: Free's small watermark is stated plainly,
  the four quote-card designs are compared, Google review sync reads "Included"
  on paid plans, and AI replies still read "Planned — not available yet".
  Nothing implies posting is connected.
- The page never starts a checkout. Its Pro button uses the session: a signed-in
  owner goes to `/account?plan=pro`, and a signed-out visitor signs in with
  Google first. Checkout, step-up and the portal live only on `/account` (#223).
- A 401 while signed out does not redirect off `/plans` (`lib/sessionExpiry.ts`
  treats `/` and `/plans` as public pages), so a visitor can read the plans and
  then choose "Continue with Google".

## Owner profile (#149)

An owner can see who they are signed in as and fix a missing or wrong display name.
One owner-authenticated endpoint serves the web profile menu (#150) and the phone
profile screen (#151), so the two cannot disagree.

- `GET /api/profile` returns `name` (null when Google supplied none and the owner
  has not set one), `email`, `nameSource` (`provider`, `owner`, or null without a
  name), `provider` (the owner's linked sign-in method, Google first, or null
  when none is linked) and `initials` for the
  avatar. It returns no
  provider tokens and no other internal ids; the owner comes from the session, so
  another owner's row is never reachable. The response is `Cache-Control: private,
  no-store`.
- `PATCH /api/profile` accepts `{ "name": "..." }`, trimmed to 1–80 characters and
  rejecting control characters with 400. The email is read-only: it is the
  verified Google identity and changing it would break account linking.
- Migration 016 adds `auth_users.name_source`. A name the owner sets is recorded as
  `owner` and survives the next Google sign-in on the web and the phone, while an
  empty name may still be filled from the provider. The demo seeder's Free owner
  has no name, so the empty state is visible after `npm run dev:seed`.
- Both cookie and mobile bearer sessions use the same guard. Anonymous requests get
  401 (the route inventory in `tests/integration/authorization.test.ts`), and
  `tests/integration/profile.test.ts` covers provider, missing and owner-edited names, the
  sign-in-after-edit case and the read-only email.
- Avatars show initials for now; keeping Google's profile picture is a later
  decision (see `docs/decisions.md`).


## Linked sign-in methods (#156)

One owner can have several sign-in methods, but every path uses one rule: the
provider plus its stable subject is the identity, never the email alone. Google
and our own email codes may still link an owner that has the same verified
address but no row for that provider; a different subject on an already-linked
address is rejected, as before (#116/#117). Apple never links by email. A provider whose email claim is not guaranteed verified
(Microsoft) creates a new owner instead of linking by email. A signed-in owner can
link another method from `/account` or the phone profile even when the emails
differ, and the last method cannot be unlinked. The phone links Google from the
profile with a native ID token through the same route.

The shared code is `lib/authLinking.ts`; `docs/auth.md` records the policy and
`docs/decisions.md` records why. Migration 017 records the method's email and
its added/last-used timestamps, and is additive. `GET /api/account/methods`,
`POST /api/account/methods` (a verified Google, Apple or Microsoft ID token) and
`DELETE /api/account/methods` are owner-wide and work with cookie and bearer
sessions. `/account` labels the providers "Google", "Apple" and "Microsoft".

Rollback: stop linking writes, retain `auth_accounts.email`, `created_at` and
`last_used_at`; old code ignores the extra columns. No owner or business data is
rewritten by the migration. `tests/integration/auth-linking.test.ts` covers link, reject,
unlink-last and the one-address/two-subject race.

Recovery has no in-app path until the verified email code (#157) ships. There is
no support override route and merging two owners remains an operator task.

## New sign-in alerts (#260)

Every successful new web or phone session sends the owner a short email: the
method (Google, Microsoft, Apple, email code), a fixed client description derived
from the User-Agent (for example "Chrome on macOS" or "Android phone app
(Android)"), and the time in UTC plus the first business's timezone when known.
It contains no code, token, IP address or geolocation, and links to `/account`.

- **Exactly once per new session.** NextAuth OAuth notifies from its post-session
  `events.signIn`; the custom web email-code and dev routes notify from
  `createWebSession`; all phone methods notify from `createMobileSession`.
  Session refresh and token renewal never notify.
- **Best effort.** The send is started after the session row exists and is not
  awaited, so a failed message cannot fail or delay sign-in. Failures log
  `sign_in_alert_failed` with method, client and a sanitized reason, never an
  address or token.
- **Recipients.** Only verified addresses: the owner row plus Google, email-code
  and Apple methods. Microsoft's address is not trusted. An owner with no such
  address gets no alert and still signs in.
- **Rate limit.** Migration `030_sign_in_alerts.sql` adds one row per owner and
  method; at most one alert per method is sent to that owner every ten minutes,
  across restarts and replicas. It is deleted with the account.
- **Sign out of all other devices.** The email tells the owner to use the action
  on `/account` when a sign-in was not them; see
  [Sign out of all other devices (#285)](#sign-out-of-all-other-devices-285).

`tests/integration/signin-alerts.test.ts` covers each web and phone path, refresh silence,
verified recipients, the limit and concurrent sign-ins, and a failed send that
leaves the session working. Rollback: drop `sign_in_alerts`; sign-in and sessions
are unaffected. No existing row is rewritten by the migration.

## Sign out of all other devices (#285)

`/account` has a **Sign out of all other devices** button in the sign-in methods
section. It asks for a fresh step-up code with the shared `StepUpCodeForm`, then
calls `DELETE /api/account/sessions`. The server removes every `auth_sessions`
row for the signed-in owner except the current one and answers
`{"ok":true,"revoked":N}`; the page shows "Signed out N other session(s)". Both
web and phone (bearer) sessions are in the same table, so one action covers both
kinds. The current device stays signed in.

- **Step-up is required.** The route calls `requireRecentStepUp()` before the
  delete, exactly like billing changes (#221). Without a code it is
  `403 {"error":"step_up_required"}`; an owner with no email address follows
  the recent-session fallback. Anonymous requests are `401`.
- **No token reaches the response or a log.** The current session's token is
  hashed with the same helper used for session lookup; the response carries only
  the count, and the tests capture the logs to prove no raw token appears.
- **Push tokens stay.** `device_push_tokens` is owner-level, not session-level,
  so ending other sessions does not unregister the owner's devices. The phone
  still unregisters on its own sign-out and Expo's `DeviceNotRegistered` cleanup
  removes dead tokens.
- **Phone width.** The action uses the standard 44px `.pl-btn`, so it follows
  the #276 rules already checked at 360×800 and 390×844.

`tests/integration/sign-out-all.test.ts` covers a cookie caller and a bearer caller, the
step-up requirement, only other sessions being removed (web and mobile), the
current session surviving, another owner's sessions remaining, anonymous `401`,
the repeat run, the untouched push token and the logs. No migration is needed.
Rollback: remove the route and button; `auth_sessions` is untouched by the code
otherwise.

## Email and password (#159)

Owners who expect a password can create one after proving their mailbox with the
existing email code, then sign in on the web with `POST /api/auth/password/signin`
and on the phone with `POST /api/mobile/session/password`. The sign-in page has a
"Sign in with a password" panel with sign-in and create-account modes; the reset
page is `/reset-password`; and `/account` has a change-password form when the
account has a credential. An owner who signed in another way can add a password
from `/account` after a fresh step-up code (#286).

- **Storage.** Migration `032_password_credentials.sql` adds
  `password_credentials` (owner-keyed, salted scrypt hash plus N, r, p and key
  length per row, verified timestamp and lock counters), `password_reset_tokens`
  (SHA-256 hashes only, 30-minute expiry, single use) and `password_throttle`
  (DB-backed per-IP and reset-request buckets, deleted by the worker 7 days after
  their last use, #342). Plaintext is never stored, logged
  or emailed.
- **Rules.** 12 to 256 Unicode code points, no composition rules, no truncation.
  The breached-password check (#286) runs at sign-up, reset, change and
  set-password: only the first five hex characters of the password's SHA-1 go to
  Have I Been Pwned's range API, the rest is compared locally, and a positive
  match is refused. A two-second timeout or an error fails open and logs
  `password_breach_check_unavailable` without the password or hash. The
  `PASSWORD_BREACH_CHECK` switch is on in production and off in development and
  tests; tests inject a fake fetcher.
- **Sign-up is verified.** The code is consumed through `lib/emailAuth.ts`, so the
  #156 linking policy and the #195 invite gate decide the owner before a credential
  exists. An unverified request cannot claim an existing owner's address.
- **Set a password while signed in.** `POST /api/account/password/set` is
  owner-wide and requires a fresh step-up. It uses the owner's primary verified
  address, reuses `createPasswordCredential()`, and refuses an owner who already
  has a password, an address another owner holds (generic message), an owner with
  no verified address, and a breached password. `/account` shows the shared
  step-up form before the first-password form.
- **Throttles.** Ten wrong passwords per account in 15 minutes lock it for 15
  minutes, doubling to 24 hours and emailing the owner; 30 failed attempts per IP
  in 15 minutes block the IP with the same backoff. Reset requests are limited to
  five per address and twenty per IP per 15 minutes. All counters live in
  Postgres, so they survive restarts and are shared by replicas.
- **Sessions.** Web uses the normal eight-hour hashed cookie session; the phone
  gets a bearer session like every other exchange. Reset deletes every session;
  change password keeps the current one and deletes the others. Sign-in alerts say
  "password".
- **Non-enumeration.** Unknown addresses and wrong passwords answer identically;
  unknown addresses still pay for one decoy scrypt. A locked account answers the
  same generic failure rather than confirming the address. Reset requests answer
  identically too, and an address without a password credential gets a no-account
  notice so the branch is not a timing oracle.

`tests/integration/password-auth.test.ts` covers hash parameters and custom stored
parameters, length rules, verified sign-up, the invite gate and linking policy,
non-enumeration, web/phone sessions, alerts, lockout and its email, IP throttling,
reset expiry/supersession/single use, session invalidation and a database/log scan
for plaintext. `tests/integration/password-set.test.ts` adds the set-password cases and the
breach check at sign-up, reset, change and set; `tests/unit/password-breach.test.ts`
covers the range request (five-character prefix only), matches, padding, fail-open
and the switch. `tests/integration/dev-seed.test.ts` checks the synthetic
`demo-password@praiseloop.invalid` owner. Rollback: stop the routes and drop the
three tables; setting the optional `PASSWORD_BREACH_CHECK=off` disables the
lookup without a deploy. Other sign-in methods are unaffected. The phone UI is
still a follow-up; the phone bearer route itself is built.

## Profile menu (#150)

The web app keeps who the owner is and what they are on under one profile button
instead of spreading account things through the nav and the business switcher.

- The profile button sits at the bottom of the sidebar and in the phone top bar.
  It shows the owner's initials and their name where there is room. Its menu has
  a name/email header, **Brand** (also reachable here on phones, #330), **Connections**,
  **Plan and usage** (the full `/account` page), **Edit name** (inline) and **Sign
  out**, which deletes the server session.
- A missing name shows an unobtrusive "Add your name" prompt in the menu and on
  the profile page, never a blank or the raw email. The email is shown read-only.
- `/account` is now the full profile and plan page: name, read-only email, inline
  name editing, then the existing plan, limits and weekly usage sections. Editing
  the name updates the menu and the page through shared state, with no reload.
- "Plan" is no longer a top-level nav item, so the tab bar is back to the four
  work screens and the five-item layout from #141 is gone. Sign out is only in the
  profile menu; it was removed from the sidebar and the phone business dropdown.
- At phone width the profile button is in the top bar and its menu is anchored to
  it, inside the viewport and above the tab bar. It is a real button with an
  accessible name; Escape and an outside click dismiss the menu, and Escape
  returns focus to the button.
- Wording and the menu items live in `lib/profileDisplay.ts` (pure and
  client-safe), covered by `tests/unit/profile-display.test.ts`. The browser
  walkthrough (open, edit the name, reach the plan page, sign out, phone width) is
  `tests/browser/profile.test.ts`.
- The demo seeder's Pro owner is named and its Free owner has no name, so both
  states can be walked with `npm run dev:seed`.


## Sign in with Apple on the web (#92)

The landing page shows **Continue with Apple** only when the server has all four web
values; the provider is omitted from NextAuth and the button disappears otherwise,
as with Microsoft. The button starts NextAuth's built-in Apple provider, which
returns to `${NEXTAUTH_URL}/api/auth/callback/apple`.

- `APPLE_WEB_CLIENT_ID` is the Services ID (the OAuth client id). `APPLE_TEAM_ID`,
  `APPLE_KEY_ID` and the `.p8` key in `APPLE_PRIVATE_KEY` complete it. The native
  app keeps using `APPLE_CLIENT_ID`; no Services ID is needed there.
- Apple requires a client secret JWT rather than a static secret. `lib/appleClientSecret.ts`
  builds an ES256 JWT with `node:crypto` (no new dependency), with the Team ID as
  issuer, the Services ID as subject, Apple as audience and a one-hour expiry. The
  provider regenerates it per NextAuth request.
- Apple posts the callback (`response_mode=form_post`), so the PKCE/state cookies
  are `SameSite=None; Secure` on HTTPS. A local HTTP deployment stays Lax and cannot
  finish the flow; Apple needs an HTTPS return URL anyway.
- The web sign-in uses `provider = 'apple'` and Apple's stable `sub`, the same
  identity the phone writes, so an owner is found on both clients. Apple's address
  (often a private relay) is recorded on the method row and is never used to find an
  existing owner by email; an Apple sign-in always creates or returns its own Apple
  owner. Linking Apple to an existing owner is the explicit signed-in
  `POST /api/account/methods` path.
- The invite gate applies: in `SIGNUP_MODE=invite`, a new Apple identity is refused
  unless its verified address (including a relay) is in `INVITED_EMAILS`; returning
  Apple identities and existing owners are unaffected.
- Covered by `tests/integration/apple-web.test.ts` (client-secret shape/claims/expiry and
  signature, hidden provider, `form_post` cookie attributes, owner creation/reuse,
  no private-relay email linking, and the invite gate). A real Apple sign-in and
  domain verification were **not** run; they wait on the owner's developer account.

## Phone sign-in (#85, #92, #158)

The phone signs in to the same owner account as the web. Google uses the native
account picker: the app sends the Google ID token to `POST /api/mobile/session`
and keeps only our bearer token in the keychain.

- **Continue with Google** appears only when the native module is present (a
  development or store build, not Expo Go) and `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID`
  is set. Cancelling the picker returns to sign-in without an error banner; a
  failed exchange shows a plain-language message.
- **Continue with Apple** appears on iOS 13+ when `expo-apple-authentication` is
  compiled in and reports available. It requests name and email, sends the Apple
  identity token (and the first-sign-in name, if any) to
  `POST /api/mobile/session/apple`, and keeps only our bearer token. Cancelling
  the Apple sheet is also a quiet no-op. The server verifies Apple's signature,
  issuer, expiry and `APPLE_CLIENT_ID`; Apple never links to an existing owner by
  email (link it from a signed-in session instead).
- **Continue with Microsoft** appears when `expo-auth-session` is present and
  `EXPO_PUBLIC_MICROSOFT_CLIENT_ID` is set. It opens Microsoft's discovery
  document and authorization page with PKCE, requests `openid email profile`,
  exchanges the code for an ID token and sends that token to
  `POST /api/mobile/session/microsoft`. Closing the browser is a quiet no-op.
  The server verifies the RS256 signature against Microsoft's multi-tenant keys,
  the v2.0 issuer and its `tid` claim, the audience and expiry, and uses
  `${tid}:${oid}` (tenant plus object id, shared across app registrations) as the identity; Microsoft never links to an existing owner by
  email. No secret is used or stored on the phone.
- Expo Go hides the Google and Apple buttons and keeps the dev-only demo owner
  and the email-code sign-in. Android hides Apple because the module and the
  platform do not offer it. Microsoft uses a browser flow and needs a development
  or store build for its registered `praiseloop://auth/microsoft` redirect URI.
- An owner with no business sees a short setup screen instead of the queue: a
  heading, one sentence that setup and branding happen on the web, **Set up on
  the web** (opens `${apiBaseUrl}/onboarding`; hidden when the build has no API
  URL) and **Check again** to reload the business list.
- Covered by `mobile/__tests__/google.test.ts`,
  `mobile/__tests__/googleSignIn.test.ts`, `mobile/__tests__/apple.test.ts`,
  `mobile/__tests__/appleSignIn.test.ts`,
  `mobile/__tests__/microsoft.test.ts`,
  `mobile/__tests__/microsoftSignIn.test.ts` and
  `mobile/__tests__/onboarding.test.ts`. The server side is
  `tests/integration/apple-signin.test.ts` and `tests/integration/microsoft-signin.test.ts`. A device
  or simulator check with the real OAuth clients, Apple account and Microsoft
  account still waits on owner setup; none was run in this change.

## Phone profile screen (#151)

The phone app reaches the profile from an initials avatar button in the queue
header; it is a normal expo-router screen with its own back button, so opening a
draft from the queue and coming back still works.

- The avatar shows initials from the name, or from the email's local part when
  Google gave no name. The queue loads the profile best-effort on focus, so a name
  edited on the profile screen shows up on the way back.
- **Name** and **email**. A missing name shows **Add your name**, a saved one
  shows **Edit name**; the email is read-only. A saved name appears immediately
  and after relaunch. The name rule is checked on the phone before the request
  (`mobile/src/profile/identity.ts`, mirroring `lib/services/profile.ts`) and the
  server's own 400 message is shown if it still rejects it.
- **Sign-in methods**: the methods linked to the owner, each with its provider
  name, email and added date (or "Added before we tracked method dates" for
  rows without one). **Unlink** asks for confirmation in the screen first and is
  disabled for the only method, with the same hint as the web page. **Link
  Google** appears when the build supports Google and it is not linked yet;
  the native ID token goes straight to `POST /api/account/methods` and is never
  stored or logged. The server's own refusal is shown on failure and the list is
  replaced from the response on success.
- **Your plan**: the plan, its limits, this week's usage per business and the
  expiry note, moved here from the bottom of the queue. The queue keeps only the
  short "weekly limit reached" message that explains an empty week.
- **This app**: the app version and the API server it is talking to, for support
  and for the demo stack.
- **Notifications**: a real toggle for the weekly reminder; see
  [Phone notifications](#phone-notifications-89) below.
- **Sign out**: revokes the session on the server, clears the stored token and
  returns to sign-in.
- Profile, plan and method requests are best-effort. A failure shows a retry on
  the profile screen and never blocks the queue, while a 401 goes through the
  session's `handleError` back to sign-in (see #137).
- Covered by `mobile/__tests__/profile.test.ts` (initials, display name, the name
  rule, method names, added dates and the unlink rule) and
  `mobile/__tests__/methods.test.ts` (list, unlink and link, 400/409 messages and
  401) plus the client's best-effort test. Manual checks on iOS and Android are
  recorded in the PR.

## Phone approval queue and sharing (#86, #87)

The phone queue is the weekly approval flow: it lists this business's drafts,
approved posts and owner-reported shared posts, keeps the last loaded queue
read-only when offline, and shows generation progress from
`GET /api/generation`. Opening a post shows the full image, caption, quote and
rating. Every mutation sends that draft's `version`; a 409 reloads the screen
and says the post changed somewhere else, like the web queue.

- **Edit, approve, archive.** Saving a caption still needs the same 1–200
  character rule as the web. Approving saves a pending caption first, so the
  owner never approves the text that is about to be replaced.
- **Make a new version.** Available for a finished draft or a failed generation.
  A confirmation dialog says that PraiseLoop writes a fresh caption and image,
  clears approval and uses one of the post's two new-version attempts.
  `POST /api/generation/regenerate` is the existing `ownerRoute`, so the phone
  uses the normal bearer session. Success returns to the queue, where the
  cleared post appears as "being made" with the generation progress. A 409 for
  a stale version or a generation that is still active reloads the post and
  explains what happened; an exhausted retry budget, the daily limit and an
  expired session each get their own plain-language message.
- **Post.** On an approved post, **Post** downloads the owner-protected PNG into
  the app cache, copies the caption and opens the system share sheet. The owner
  is told to paste the caption because Instagram does not accept it from another
  app, and the post is only marked `shared` after they answer "Did you post it?".
- **Save to Photos.** Also on an approved post, **Save to Photos** downloads the
  same PNG and adds it to the device library with `expo-media-library`. The
  photo-library permission is requested only when the button is pressed, and
  only for adding photos. A denied permission explains how to enable it in the
  phone's settings; a failed download keeps the reason on screen; the cached
  copy is deleted afterwards. The module is required lazily, so Expo Go and Jest
  still start without it, and it is unavailable there rather than fatal.
- Covered by `mobile/__tests__/queueState.test.ts`,
  `mobile/__tests__/drafts.test.ts`, `mobile/__tests__/shareFlow.test.ts`,
  `mobile/__tests__/regenerateFlow.test.ts`,
  `mobile/__tests__/saveToPhotosFlow.test.ts`,
  `mobile/__tests__/queueScreen.test.tsx` (loading, empty week, generation in
  progress, server/offline errors and the last loaded queue staying visible when
  a refresh fails) and `mobile/__tests__/draftScreen.test.tsx` (loading, load
  error, caption validation, approve, archive, a 409 that reloads the post, and
  the version sent with each mutation). Manual iOS and Android checks with
  Instagram and Facebook installed are still recorded in the PR.

## Delete account (#93)

An owner can delete their account from the web profile page (`/account`) or the
phone profile screen. Both show what is removed, say that a web subscription is
cancelled for them, state that an App Store or Google Play subscription must be
cancelled in its store, and require typing `DELETE` before the button works. The
phone copy has no purchase link or prompt.

- `DELETE /api/account` takes `{"confirm": "DELETE"}` and is owner-wide, so the
  phone's bearer session works as well as the web cookie. Anything else is a
  `400` with no changes. The session cookie is cleared on a successful cookie
  request.
- Before local data is deleted, every `owner_subscriptions` row that can still
  bill is cancelled through the provider (store subscriptions are skipped because
  we cannot cancel them). A failed cancel returns `503` with a retry message and
  deletes nothing, so the owner stays signed in and a retry is safe even if an
  earlier attempt cancelled only some rows; a second cancel and a subscription
  already missing at Stripe are success (#223). An owner with no subscriptions
  needs no billing provider and makes no network call. A provider event that
  arrives after the owner is gone is acknowledged and records nothing, and a
  still-billable subscription is cancelled at Stripe (#220, #223).
- The deletion, cascade list, media cleanup and the "nothing is kept today"
  policy are documented in [auth.md](auth.md#deleting-an-account-93). There is no
  soft delete or recovery period.
- After success the web page signs out and returns to `/`; the phone clears the
  keychain token and returns to sign-in. The server already deleted the session,
  so the phone's normal sign-out treats the revoke call as best-effort.
- Confirmation, wording and error handling are `mobile/src/profile/accountDeletion.ts`
  with `mobile/__tests__/accountDeletion.test.ts`; the API call is
  `mobile/src/api/account.ts`. `tests/integration/account-deletion.test.ts` runs against a
  disposable database (owner A deleted, owner B untouched, media and sessions
  checked, live subscriptions cancelled, a failed cancel and a retry) and is in
  the `npm test` chain. `tests/integration/billing.test.ts` covers the late event and
  `tests/integration/stripe-billing.test.ts` covers Stripe cancels and repeat attempts.
- Rollback: no schema change is involved. Restoring a deleted account is not
  possible; stop deploying the route to disable the feature.

## Weekly "your posts are ready" email (#275)

Web-first validation has no push notification on the web, so the worker emails the
owner when a business's weekly batch finishes. The email step runs in the same
worker tick as the push step (`worker/index.ts`) and both read one definition of
a finished batch (`readyPeriods` in `lib/services/push.ts`), so a business with
no registered device still gets told, and a business that is still generating
gets neither.

- **Recipient and content.** One plain-text email to the owner's primary verified
  address (the account address first, then a verified Google/email/Apple method;
  a Microsoft address is excluded because it is not guaranteed to be the
  owner's). The choice lives in `lib/verifiedEmails.ts`, shared with the new-sign-in
  alert. It says how many posts are ready for that business and links to
  `${NEXTAUTH_URL}/approval?businessId=<id>`. It carries no review text, caption
  or token, and nothing logs the address.
- **Idempotency.** Migration 031 adds `weekly_email_deliveries`, one row per
  business and weekly period. The row is claimed with `INSERT … ON CONFLICT DO
  NOTHING` before the transport is called, so a restart, a duplicate delivery or a
  second worker sends nothing again. A provider failure marks the row `failed`
  and is not retried, keeping the email at-most-once; Resend also receives the
  deterministic idempotency key `weekly-ready-<business>-<period>`.
- **Opt out.** `auth_users.weekly_email_enabled` defaults to true. The **Emails**
  section on `/account` (`/account#weekly-email`) toggles it through
  `GET`/`PATCH /api/account/preferences`, and every email links to that section.
  Turning it off stops future emails; it does not delete past delivery rows.
- **Best effort.** Generation has already finished, so `emailTick` catches a
  missing transport, a missing `NEXTAUTH_URL`, an absent verified address and
  provider errors. A failure is logged with the business id and a sanitised error
  code only; the worker step cannot fail the generation tick.
- Covered by `tests/integration/weekly-email.test.ts`: the template and links, one email
  per business and period on the fake transport, no email while a job is still
  running, the owner switch, the verified-recipient fallback, a provider failure
  that records `failed`, leaves generation untouched and is not retried, two
  businesses each getting their own email, missing `NEXTAUTH_URL`, the preference
  API, and no address in the log lines.
- Rollback: remove the worker step and the account section; the email is
  independent of posting, and dropping the table removes only delivery history.

## Posting-day reminders (#310)

Owners post approved drafts themselves from the phone share sheet. The worker
emails them on the posting days they already chose in `businesses.posting_slots`
(Tue/Thu/Sat 10:00 by default, in the business's timezone). There is no second
schedule, and the email never posts anything.

- **When.** `reminderTick` (`lib/services/postingReminder.ts`) runs after the
  weekly email in the same worker tick. A business qualifies when a slot starts
  on its local day and the local time is from that minute up to three hours
  later, so a restarted worker still sends but a stale one does not send at night.
- **Content.** One plain-text email to the owner's primary verified address, with
  the business name and `${NEXTAUTH_URL}/approval?businessId=<id>#post-<draftId>`
  to the oldest approved draft. That card has the matching id, is marked and
  scrolled into view, and the hash survives a sign-in redirect. No review text,
  caption or token goes into the email or the log.
- **Idempotency.** Migration 036 adds `posting_reminders`, unique on
  (business_id, local_date). The row is claimed with `INSERT … ON CONFLICT DO
  NOTHING` before sending, so two concurrent ticks or a restart send at most one
  email per business per local day. A provider failure marks the row `failed` and
  is not retried. Rows cascade with the business, the draft and the account.
- **Opt out.** `auth_users.posting_reminder_enabled` defaults to true. The Emails
  section on `/account` (`/account#posting-reminders`) toggles it through the same
  `GET`/`PATCH /api/account/preferences` as the weekly email. Demo owners on a
  deployed dev stack are switched off like the weekly email because their
  addresses are `.invalid`.
- Covered by `tests/integration/posting-reminder.test.ts`: template and link, timezone and
  window, one per local day across repeated and concurrent ticks, nothing or no
  verified address, opt-out, provider failure, missing `NEXTAUTH_URL`, the
  preference API and deletion cascade. `tests/browser/approval.test.ts` checks
  the card link and the phone-width toggle.
- Rollback: remove the worker step, the account switch and the card anchor; the
  table holds no data the owner needs.
- Follow-up: web push is not built. The service worker exists only for
  installability and does not handle push, so these reminders are email-only.

## Phone notifications (#89)

Push is the weekly way back into the app: the worker sends "posts are ready" for
a business (#88) with a deep link to that business's queue. #89 adds the phone
half.

- **Permission**: after the first successful sign-in the queue shows a card
  explaining "We'll tell you when your week of posts is ready". Only **Turn on
  notifications** asks the OS; **Not now** stores the choice in the same keychain
  used for the session (`expo-secure-store`) and unregisters any cached token, so
  it behaves like the Profile switch. The card re-reads the stored choice every
  time the queue regains focus, so turning notifications on in Profile removes it
  without a relaunch. The explanation is hidden in Expo Go, on simulators and
  when the build has no EAS project id, because no token can be obtained there.
- **Registration**: the app lazily requires `expo-notifications` and
  `expo-device` (Expo Go and Jest still start). It reads the project id from
  `Constants.expoConfig?.extra?.eas?.projectId` or `Constants.easConfig?.projectId`
  (`app.config.ts` fills the former from `EXPO_PUBLIC_EAS_PROJECT_ID`) and calls
  `POST /api/mobile/push-tokens` with
  `{token, platform: "ios"|"android"}`. A signed-in launch with notifications on
  refreshes the token. Sign-out calls `DELETE /api/mobile/push-tokens`
  best-effort before revoking the session. If a relaunch cleared the in-memory
  token, turning notifications off stores a pending marker; the next launch or
  sign-out obtains the token and removes the registration once it can, and keeps
  the marker while the OS still cannot provide one.
- **Deep link**: a notification tap parses
  `praiseloop://queue?businessId=<id>` and checks a positive integer before
  navigating. With no session the target is kept in memory until sign-in, then
  the queue opens for that business; an id the owner does not own falls back to
  the first business. The link applies once: after it opens the queue, a focus or
  pull-to-refresh reload keeps the business chip the owner selected instead of
  snapping back to the old URL parameter, while a new link selects again.
- **Settings**: the profile's Notifications section is a switch. Off unregisters
  the device and remembers the choice. On requests permission if needed and
  registers. A denied OS permission is explained with a link to system settings.
- Covered by `mobile/__tests__/notifications.test.ts` (permission mapping and
  denial, register/unregister calls with a mocked API, a pending marker when the
  token is unavailable, deep-link parsing and routing with/without a session, the
  stored choice, the toggle and launch refresh),
  `mobile/__tests__/queueSelection.test.ts` (a link applies once, a refresh keeps
  the owner's chip choice, and an unowned id is ignored) and
  `mobile/__tests__/notificationNative.test.ts` (mocked native module, project id,
  token cache, permission read/request). No physical device was available: the OS
  prompt, real Expo delivery and the tap on hardware are still manual checks.
- Owner setup, not committed: an APNs key for iOS, a Firebase/FCM project for
  Android and the EAS project id (see `mobile/README.md`). Without them the app
  says notifications are unavailable rather than failing at launch.
- Rollback: remove the notification modules, the queue card and the profile
  section; the preference key and server tokens are ordinary local/API state,
  and removing a token from the server simply stops deliveries.

## Installable web app (#273)

The owner can put PraiseLoop on a phone's home screen and open it without the
browser bars, so the pilot needs no app-store account (#271). The web app is a
Progressive Web App: installable, but deliberately not offline-capable.

- **Manifest**: `app/manifest.ts` is served by Next at `/manifest.webmanifest`
  with `application/manifest+json`. It names the app, starts at `/approval`
  (the weekly queue) in `standalone` display, and takes the theme and background
  colours from the `--pl-green` and `--pl-ground` design tokens. The name,
  colours and icon list live in `lib/installable.ts`; the same module supplies
  the page metadata and viewport theme colour, so the manifest and the HTML
  cannot disagree.
- **Icons**: `scripts/generate-pwa-icons.ts` generates the committed PNGs from
  the existing app logo (`mobile/assets/icon.png`) with Sharp:
  `public/icons/icon-192.png`, `icon-512.png`, `icon-maskable-512.png` and
  `public/apple-touch-icon.png`. The maskable file uses the full-bleed logo
  whose mark is inside the Android safe zone. `metadata.icons.apple` links the
  180×180 touch icon, and `metadata.appleWebApp` plus
  `other: {"apple-mobile-web-app-capable": "yes"}` add the iOS standalone tags
  (iOS ignores the manifest for these).
- **Add to Home Screen hint**: `app/ui/InstallHint.tsx` is rendered by
  `AppShell` only after the owner's session and businesses load. The pure rule in
  `lib/installHint.ts` shows it only when the visitor is signed in, is on a phone
  that can install, is not already in standalone mode, and has not dismissed it.
  iPhone Safari sees "Tap the Share button, then choose Add to Home Screen";
  Android waits for the browser's `beforeinstallprompt` event and offers an
  **Install** button that calls it. Third-party iOS browsers and in-app browsers
  (Instagram, Facebook) cannot install, so they get nothing. Dismissal is stored
  under `praise-install-hint-dismissed` in `localStorage`; the hint never asks
  again on that phone. A desktop browser and signed-out visitors never see it.
- **Service worker**: `public/sw.js` is intentionally minimal: it registers a
  fetch listener for the browser's installability check and caches **nothing**.
  Owner reviews, captions, drafts and media therefore never enter a service
  worker cache, and there is no web push. `ServiceWorkerRegistrar` registers it
  only in production, so development is not shadowed by a stale worker.
- **Public reachability**: the manifest, icons, touch icon and service worker
  are static public assets, not API routes; `proxy.ts` only blocks
  `/generated/*`. Nothing in them contains owner data, and `/approval` still
  requires a session. `tests/integration/authorization.test.ts` is unchanged and passes.
- **Tests**: `tests/unit/installable.test.ts` (in `npm test`) checks the manifest
  fields and content, the design-token colours, each committed icon's format and
  exact size, the Apple metadata, that the worker has no Cache API use or push,
  and the full visibility/dismissal/platform rule. `tests/browser/installable.test.ts`
  (in `npm run test:browser`) fetches the public manifest and icons over HTTP,
  checks the rendered iOS/theme/manifest tags, and drives Chromium as iPhone
  Safari (hint, dismissal survives reload), Android (no hint before
  `beforeinstallprompt`, then Install calls it), desktop and signed-out phone.
- **Manual phone check**: **not run**. Installing from Safari on a real iPhone
  and from Chrome on a real Android phone, and confirming the standalone launch,
  still need hardware.
- **Rollback**: remove the manifest route, install metadata, hint component,
  registrar and `public/sw.js` plus its icons. Browsers that already installed
  the app keep an installed shortcut, and a previously registered worker keeps
  running until the site is revisited or the shortcut is removed; no owner data
  or database row depends on this feature.

## Privacy, terms and support pages (#262, moved to praiseloop.ca in #292)

The privacy policy, terms of service and support page live on the static `praiseloop.ca` website
(GitHub Pages, repo `PraiseLoop/praiseloop.github.io`), not in this app. Those are the URLs given
to Meta App Review, Google OAuth verification, Stripe and the app stores:
`https://praiseloop.ca/privacy/`, `/terms/` and `/support/`. Keeping one copy stops the app and the
website from making different promises (the app's former copy claimed nightly backups and live
billing that the website correctly did not).

- **Links.** `lib/legalLinks.ts` holds the three URLs and the support address
  (`hello@praiseloop.ca`). The landing/sign-in footer and its "By continuing you agree to our Terms
  of Service and Privacy Policy" line, the plans footer and the account page link to the website.
  The new-sign-in alert email names the same support address.
- **Old paths.** `/privacy`, `/terms` and `/support` in the app are temporary (307) redirects to the
  website, set in `next.config.mjs`, so links already handed out keep working and the move can be
  reversed without browsers holding a cached permanent redirect.
- **Changing the wording.** Edit the website repo, not this one. When a fact changes in the app
  (backups, billing going live, a new service provider), update the website in step.
- **Tests.** `tests/unit/legal-pages.test.ts` fails if an in-app copy returns, checks every entry point
  links to the website and that the redirects exist; `tests/browser/legal-pages.test.ts` checks
  the redirects and the landing links against a built app without loading the real website.
- **Rollback:** restore the three route folders and `app/ui/LegalPage.tsx` from git, remove the
  redirects and point the links back. No schema or API change is involved.

## Demo owner picker (#154)

In a development process with `MOBILE_DEV_AUTH=1`, the phone sign-in screen and
the web landing page each offer one button per seeded synthetic owner: **Pro
demo owner**, **Business demo owner**, **Free demo owner** and **Email demo
owner**. The Free owner walks the watermark, weekly limit and plan page; the
Business owner walks the Business plan and shows a seeded web subscription
(#219); the email-only owner walks the
account with no businesses (`npm run dev:seed` creates all four).

- The phone still uses `POST /api/mobile/session/dev` with
  `{"owner":"pro"|"business"|"free"|"email"}` and a bearer token.
- The web uses `POST /api/dev/session` with the same body. It creates the normal
  hashed `auth_sessions` row and NextAuth cookie, so the whole web app works
  without Google. `GET /api/dev/session` supplies the button labels; it and the
  POST answer 404 when the flag is off, and the POST also requires the app's own
  Origin.
- Unknown owner keys are 400; only the seeded demo rows are reachable, never a
  real owner. Production builds answer 404 even with the flag set.
- Verify with `TEST_DATABASE_URL=... npx ts-node tests/integration/dev-auth.test.ts`
  (gates, unknown key, a working web cookie that reads `/api/profile`) and
  `npx ts-node tests/integration/authorization.test.ts` without `MOBILE_DEV_AUTH`. The
  phone's list is covered by `mobile/__tests__/demoOwners.test.ts`.
- Rollback: remove the buttons and routes; the demo owners are ordinary
  `auth_users` rows, so no data migration is involved.

## Phone-width owner screens (#276)

Owners validate PraiseLoop as a web app used in their phone's browser (#271), so
every owner-facing page has to work at phone width, not only on a desktop.

- Target sizes are 360×800 and 390×844. The shell already swaps the sidebar for a
  top bar and a fixed bottom tab bar at 760px and below; the content column keeps
  96px of bottom padding so the tab bar never covers the last card or button.
- The bottom bar has four tabs: This week, **Results**, Schedule and Reviews (#330).
  Brand lives in the profile menu at every width. Results' metric tabs keep 44px
  targets and two-column wrapping; Schedule's Upcoming / Past switch works at both
  phone sizes, with `?view=past` linkable and no separate History tab.
- What was fixed, by page: **Reviews/import** — the native file input's intrinsic
  width (about 375px) made the document 420px wide at 360px; fields now cap at
  their container and file inputs get a full-height target. **Account** — a long
  unbroken email address widened the page to 515px; long words now wrap. **Plans**
  and the **sign-in** page — header and helper links get 44px targets. **Approval**
  (including caption editing and skipped posts), **Schedule**, **Brand** and the
  legacy **Quotes** tool — grid tracks use `minmax(min(100%, …), 1fr)`, long
  captions, quotes and reviewer links wrap, and disclosures are 44px targets.
- Global rules live in `app/globals.css`, not one-off page styles: buttons, inputs,
  selects, tabs, profile menu items and `<summary>` disclosures are at least 44px;
  text fields use 16px text so iOS does not zoom on focus; `body` wraps unbroken
  strings and `html` keeps iOS from inflating text.
- `tests/browser/phone-width.test.ts` (part of `npm run test:browser`) signs in to
  a synthetic owner and loads `/approval` (with its one results line, no skipped
  posts), `/schedule` (including the Past switch), `/results` (chart and metric
  tabs), `/reviews`, `/brand`, `/account`,
  `/connections`, `/onboarding?new=1`, a finished onboarding carousel, `/plans`,
  and the signed-out landing page with the email-code form open, at both sizes. On
  each it asserts `document.documentElement.scrollWidth <= innerWidth`, no visible
  control under 44px, no text field under 16px, and bottom padding at least the tab
  bar height.
- No redesign, no new dependency and no schema change: the fixes are the existing
  design system's spacing, wrapping and touch-target rules. The manual check in a
  real phone browser (keyboard, safe areas, iOS zoom, share sheet) is still an owner
  task on the roadmap.
- Rollback: revert the CSS and the browser test; nothing persists.

## Post to Google (#312)

An approved post card shows **Post to Google** when `POSTING_MODE` is `draft` or `live`,
Google review sync is configured, the plan has `automaticPosting`, and the business has an
active Google connection. The click is the owner's approval to publish that one post;
nothing is queued any other way.

- The request is stored in `google_posts` (one row per draft) and the worker sends it on
  its next tick (up to `DRAFT_PIPELINE_INTERVAL_MS`, 60 s by default). Plan, connection,
  location, caption and image are re-checked then: editing, unapproving or skipping the
  post first withdraws it. A request older than two hours is not sent.
- The card shows sending, checking, posted (with Google's link), not published, or "we're
  not sure". An unproven outcome is never resent; the owner checks their profile and says
  which it was.
- The draft stays **approved** and in Ready to post, so it can still be shared to
  Instagram or Facebook. Once shared, it moves to Schedule → Past, which keeps the Google
  status and the "which was it" buttons. Once live it cannot be sent to Google again; if it
  is edited afterwards the card says an earlier version was posted. A Google post does
  not yet count as posted on the Results page.
- `draft` mode runs the checks and sends nothing.
- The image uses the tokenized `/api/public-media` link, revoked when the post settles.

Not built: sending automatically on posting days, and the phone app. Tests:
`tests/integration/google-post.test.ts`, `tests/unit/google-post-view.test.ts`,
`tests/browser/google-post.test.ts`. Rollback: set `POSTING_MODE=off` to stop all sends.
