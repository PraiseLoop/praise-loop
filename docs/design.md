# Design overview

**Read this first.** It is the map of how PraiseLoop works and why, written for people and agents
who are about to change it. It summarises and links; the detailed, authoritative text lives in the
other docs. When you change behaviour, update the detailed doc and the matching line here.

Last reviewed: 2026-12-09 (live Meta Graph publishing client built and offline-tested against the documented REST endpoints, with the unconfigured client still failing closed, #234; This Week split into This Week / Results / Schedule → Past, with one compact results line, a daily Google bar chart with a metric switch, and a four-tab phone bar with Brand in the profile menu, #330; Google Business Profile performance metrics stored by the worker and now shown as a daily chart on the Results page, built behind `GOOGLE_PERFORMANCE_SYNC`, #323 part 2; Results card on its own page with posts, reviews and the period switch from our own data, #322; Google Business Profile local-post feasibility checked and offline client built, #312 part 1; posting-day reminder email on the owner's existing posting slots, card deep link and phone-width account switch, #310; Buffer integration removed, automatic posting marked planned and share sheet confirmed as the pilot route, #29/#234; Google Business Profile scheduled review sync in the worker and plan copy shipped, #46 part 3; owner connect, location picker and status built behind a flag, #46; Google Takeout format confirmed, #233; legal and support pages moved to praiseloop.ca, #292; public privacy, terms and support pages, #262; set a password while signed in and breached-password check, #286; sign out of all other devices, #285; email and password sign-in, #159; phone-width owner screens, #276; weekly "posts ready" email, #275; web Sign in with Apple, #92; new-sign-in alerts, #260; provider-neutral plan and account copy, #234; Stripe checkout, webhook and portal, #223; direct Meta publishing, #234; invite-only sign-up, #195; Google Takeout review import, #233).

| Doc | What it is the source of truth for |
| --- | --- |
| [product.md](product.md) | What we are building, for whom, MVP scope and non-goals |
| [architecture.md](architecture.md) | Stack, module boundaries, data-flow rules, security rules |
| [auth.md](auth.md) | Every sign-in method, sessions, linking policy, account deletion |
| [features.md](features.md) | One section per shipped feature (what it does, tests, rollback) |
| [decisions.md](decisions.md) | Dated log of decisions and why (add one for anything architectural) |
| [mobile-plan.md](mobile-plan.md) | Why the product is mobile-first, phases, plans and pricing |
| [billing.md](billing.md) | The billing and tiers investigation, subscription data model, Stripe checkout/webhook/portal and order of work |
| [integrations.md](integrations.md) | Email, direct Meta publishing (not yet available) and Google Business Profile feasibility and status |
| [development.md](development.md) | Running it locally, env variables, tests, hosting, backups |
| [android-release.md](android-release.md) | Building the Android APK on a tag for Obtainium |
| [roadmap.md](roadmap.md) | What is built, what is next in order, owner tasks and blockers. Read it when asked "what's next?" |
| [pilot.md](pilot.md) | The paid-pilot plan and how observations are recorded |
| `CLAUDE.md`, `CONTRIBUTING.md` | Working rules for agents and contributors |

## 1. What the product is

PraiseLoop turns a local business's existing customer reviews into branded social posts. Each
week it picks the best review quotes, writes captions, renders a quote-card image in the business's
brand, and puts the drafts in front of the owner for approval. Nothing is ever posted without the
owner's approval. For the MVP the owner posts from their phone through the system share sheet; a
real scheduler integration is a later paid feature.

The owner is the only user type. One owner can have several businesses (limited by plan), and each
business has reviews, a brand, drafts and a weekly target.

## 2. System map

```text
 Owner's phone (Expo app, mobile/)      Owner's browser (Next.js pages, app/)
            │  bearer session                   │  cookie session
            └──────────────┬────────────────────┘
                           ▼
             Next.js API routes  (app/api/**, every one wrapped in ownerRoute)
                           │  lib/services/**  (domain logic)
                           ▼
                      Postgres  ◄──────────── Worker (worker/index.ts)
              (system of record, outbox)       BullMQ over Redis delivers generation jobs;
                                               Postgres decides what is allowed and done
                           │
        shared media volume: rendered PNGs, served only via /api/media/<name>
```

- **Web app** (`app/`): Next.js (App Router) UI and the API. Pages: landing/sign-in, onboarding,
  approval ("This week"), results, schedule (with an Upcoming / Past switch), brand, reviews/import, quotes, plan and profile (`/account`),
  and public `/plans`. The privacy policy, terms and support page live on the `praiseloop.ca`
  website; the app links there and redirects its old `/privacy`, `/terms` and `/support` paths (#292).
- **API** (`app/api/**`): the only way any client writes data. No client talks to Postgres, the AI
  provider, Google, Resend or Expo directly.
- **Domain logic** (`lib/`, `lib/services/`): everything with rules lives here, not in route files
  or components, so the web, the phone API, the worker and the tests share one implementation.
- **Worker** (`worker/index.ts`): generates captions and renders images in the background. Redis/BullMQ
  only *delivers* jobs; Postgres (the `generation_jobs` outbox, weekly periods, renewable leases) is
  the authority, so a lost Redis message or a restart cannot double-spend or lose work.
- **Phone app** (`mobile/`, its own package, Expo SDK 58 + Expo Router): sign-in, weekly queue, draft
  detail (edit, approve, archive, new version, share/save), profile. It uses only the HTTP API.
- **Hosting**: Docker Compose. The pilot runs on a home server behind a Cloudflare Tunnel (see
  `docker-compose.pilot.yml`, `ops/`, [development.md](development.md#pilot-hosting)); managers that
  take one compose file (Dockhand) use `docker-compose.standalone.yml`, which must stay in step with
  the two real files; a small VPS is planned for paying customers (#98).

## 3. Core domain

### Pipeline

reviews (CSV import, `source='manual'`; Google Takeout import, `source='google_takeout'`; scheduled Google Business Profile sync writes `source='google'` behind `GOOGLE_REVIEW_SYNC`; the removable Apify stopgap writes `source='apify_google'`) → `quoteSelector` ranks candidate
quotes → `lib/services/generation.ts` reserves the week's quota (`generation_periods`) and enqueues
`generation_jobs` → worker writes caption + rendered PNG into `draft_posts` → owner approves →
owner shares from the phone and confirms "I posted it" (`shared`).

- Weekly generation is per business, in the business's timezone (`lib/timezone.ts`), and capped by
  the owner's plan (`postsPerWeek`) and a per-owner daily AI-call limit
  (`OWNER_GENERATION_DAILY_LIMIT`, `chargeGeneration` in `lib/authorization.ts`).
- Rendering (`lib/services/imageRenderer.ts`, sharp) is deterministic: same inputs give the same
  PNG. Filenames contain the draft id and a content digest. Images live on the shared media volume
  and are served **only** through `/api/media/<name>` with an ownership check, never from `public/`.
- Captions come from OpenAI or OpenRouter (`lib/services/captions.ts`; OpenAI wins if both keys are
  set; the OpenRouter model is always an explicit setting). A stored *brand voice* (learned from the
  owner's website, Pro only) is added to the prompt when present; otherwise the business's tone
  setting is used.

### Draft lifecycle

Statuses: `draft`, `approved`, `shared` (owner-reported, never shown as verified), `scheduled`,
`published` (reserved for direct Meta publishing, #234/#263, and not offered yet), `failed`, `archived`.

All owner changes go through `draftMutation` in `lib/services/draftLifecycle.ts`: an optimistic
`version` check (409 when stale), blocked while generation is active or provider scheduling exists,
and every transition writes an append-only `draft_events` row (a database trigger records the actor
and reason). The posting worker uses `providerDraftTransition` from the same module, so its
scheduled → published/failed moves follow the same lock, expected-status and version rules; the
trigger appends the event with actor `worker`. "Make a new version" clears the caption and image and
re-queues generation. Scheduling fails closed. Nothing auto-posts.

### Data model (Postgres; migrations in `db/migrations/NNN_name.sql`, forward-only)

| Area | Tables |
| --- | --- |
| Owners and sign-in | `auth_users`, `auth_accounts` (provider + provider account id → owner), `auth_sessions` (web and mobile, hashed token), `email_sign_in_codes`, `sign_in_alerts`, `password_credentials`, `password_reset_tokens`, `password_throttle` |
| Business content | `businesses` (brand colours/tone/voice, timezone, weekly target), `reviews`, `draft_posts`, `draft_events` |
| Generation | `generation_periods`, `generation_jobs`, `posting_slot_claims`, `google_posts` (#312) |
| Plans and usage | `owner_plans`, `owner_plan_events`, `owner_subscriptions`, `billing_events`, `owner_usage` |
| Notifications | `device_push_tokens`, `push_deliveries`, `weekly_email_deliveries`, `posting_reminders` |
| Integrations (stubbed/live) | `google_connections` (+ `google_oauth_states`, `google_pending_grants` for #46 connect), `google_daily_metrics` (#323 performance metrics), `apify_review_places`, `apify_review_runs` |

Rules: migrations are additive and data-preserving; parallel PRs collide on the number, so renumber
the later one when rebasing (renumbering an applied file is safe: the runner matches the name after
the number). A schema change needs an issue and a migration. `lib/db.ts` `query()` joins an active
`transaction()` automatically (AsyncLocalStorage), so a `query` inside a transaction callback is
transactional.

## 4. Identity, sessions and authorization

- **Identity = provider + stable subject**, never an email by itself. Providers: `google`, `email`
  (one-time code), `apple`, `microsoft`. Email and password (#159) is an extra credential on an
  owner, not another `auth_accounts` provider: sign-up proves the address with the email code, so
  the same linking rule applies. Microsoft's subject is `<tid>:<oid>` (`sub` differs per app
  registration, so it must not be used). One owner can have several methods (`auth_accounts`).
- **Linking policy** lives in one place, `lib/authLinking.ts` (`signInWithIdentity`,
  `linkIdentityToOwner`, `unlinkMethod`). A sign-in may *find an existing owner by email* only when
  the provider guarantees the address is verified (Google, our own email codes). Apple and Microsoft
  never link by email; they create their own owner or are linked from a signed-in session. An owner
  already linked to a *different* subject for the same provider is rejected. The last method can't be
  unlinked. Owners are never merged automatically. Decided and accepted: an email code can sign in
  to an existing Google owner with the same verified address (risk: a reassigned mailbox). Before
  billing (#221) the owner kept that path unchanged and added a fresh-code step-up for sensitive
  steps: the billing portal and plan changes call `requireRecentStepUp`, which needs a code sent to
  the address on the signed-in owner's row within ten minutes (or, for owners with no address, a
  session under ten minutes old). It pauses the action; it does not protect against whoever holds
  the mailbox. A best-effort new-sign-in alert email (#260) now notifies verified addresses after
  every new web or phone session, with a per-owner/per-method ten-minute limit; it records the
  method, rough client and time, never a token or code. Password sign-up (#159) rides the same
  email-code step: no credential is written until the address is verified, so an unverified attempt
  cannot claim an existing owner, and a verified one may add a password to that owner. A signed-in
  owner can add a first password from `/account` after a fresh step-up, using their primary verified
  address (#286, `POST /api/account/password/set`). Passwords are checked against Have I Been
  Pwned's k-anonymity range API at sign-up, reset, change and set: only the first five SHA-1 hex
  characters leave the server, and an unavailable lookup fails open. See
  [auth.md](auth.md) and [decisions.md](decisions.md).
- **Pilot sign-up gate** (#195): `SIGNUP_MODE` is `open` (default) or `invite`, and `INVITED_EMAILS`
  is a comma/whitespace allow-list compared case-insensitively. The gate lives in
  `lib/signupPolicy.ts` and is consulted by `signInWithIdentity` only when it would create a new
  owner, so returning identities, existing owners and linking a method to a signed-in owner are
  never blocked. An invalid mode fails closed to `invite` with one warning. A refusal on the phone
  is `403 {error:"invite_only"}`; on the web it returns to `/?error=invite_only`; the email request
  route does not reveal invitation or ownership. Apple's private-relay or missing address must
  itself be invited, and invite codes for Apple are the follow-up. No schema change.
- **Sessions**: web uses NextAuth with revocable database sessions (cookie, 8 hours); the phone uses
  hashed bearer tokens in the same `auth_sessions` table (`kind='mobile'`), stored in the keychain.
  Any 401 on the phone clears the token and returns to sign-in.
- **Every route under `app/api` must be wrapped in `ownerRoute`** (`lib/authorization.ts`): it
  resolves the session, checks ownership of the business or draft, applies CSRF/origin rules for
  cookies and upload limits. `tests/integration/authorization.test.ts` calls every exported handler anonymously
  and expects 401, so a route is public only if explicitly allow-listed there (mobile config, the
  sign-in exchanges, the dev routes). Routes that are owner-wide rather than business-scoped are in
  `OWNER_WIDE_PATHS`.
- **Plans and entitlements** (`lib/services/entitlements.ts`): one effective plan per owner
  (`free`/`pro`/`business`), enforced on the server; clients read `GET /api/entitlements` and never
  unlock anything themselves. The manual grant stays in `owner_plans`, provider subscriptions live in
  `owner_subscriptions`, and the effective plan is the highest active grant in `PLAN_ORDER` (#219).
  Every change appends to `owner_plan_events`; a provider event only ever writes the subscription
  tables. Free: 1 post/week, the Classic quote-card design, watermark, 1 business, no automatic posting. Pro: 5 posts/week, no
  watermark, brand voice, an `automaticPosting` entitlement that is planned and not available yet
  (Meta verification/App Review, #263), all four quote-card designs, 1 business;
  Google review sync ships on paid plans (connect, worker schedule and plan copy all enforce `reviewSync`); AI replies are planned and are not sold until the server enforces them (#218). Business: Pro's features plus 5 businesses. Expired Pro or
  Business falls back to Free without deleting data, so automatic posting is refused and queued
  posts fail closed, and a saved Pro design stays saved but new images render the Classic design.
  After any downgrade only the oldest
  businesses within the limit generate, and the rest are paused until an upgrade (#217). Plan
  changes are operator grants, or a verified Stripe webhook from a checkout or the customer portal
  (#223); there is no self-service upgrade outside payment. The fake billing provider can walk a
  subscription locally but is refused in production (#219); Stripe web billing (#225) is built and
  store subscriptions (#95) are not. Deleting an account cancels every live provider subscription
  first, and a failed cancel leaves the account and sessions intact (#220). The design is in
  [billing.md](billing.md).
- **Dev sign-in** (`MOBILE_DEV_AUTH=1`, never in production): demo owners (Pro, Business, Free, email-only,
  password) on the phone and the web landing page, backed by `lib/devAuth.ts` and the dev seeder.

## 5. Clients

### Web
Server-rendered shell (`app/AppShell.tsx`) holding the session, businesses and profile in context.
Sign-in options: Google, Apple and Microsoft (when configured), email code, email and password
(#159, with create-account, forgot-password and `/reset-password`), dev demo owners. The sidebar
has This week, Results, Schedule, Reviews and Brand (#330); the phone bar has the first four, and
Brand is in the profile menu. Profile menu with name editing, Brand, plan and usage page, sign-in
methods list (link/unlink), password change, sign out of all other devices (step-up confirmed, #285),
delete account.
This Week (/approval) keeps only the posting banner, one results line linking to /results, and the
drafts that need the owner: Needs your OK, Ready to post, Needs attention and Being made. /results
holds the full period-switching card and one daily Google bar chart with a four-metric tab switch
and dots for days a post went out. Schedule (Upcoming / Past, `?view=past`) holds the posting slots,
Scheduled posts, and Past posted/skipped posts with Bring it back; there is no separate History tab.
The Expo app's matching split is deferred (#330).
Sharing (web): an approved draft posts through the Web Share API from the approval queue, with the
same download-and-copy fallback and "Did you post it?" confirmation as the phone (#274). On a
computer the card skips the share sheet: one Save image & copy caption button, links to Meta Business
Suite and instagram.com, then the same confirmation (#311).
A posting-day reminder email (#310) links to one approved card (`#post-<id>`), which is marked and
scrolled into view; its fragment survives sign-in. The `/account` Emails section toggles it.

The web is validated as a phone app used in a browser (#271). At 760px and below the sidebar becomes
a top bar plus a fixed bottom tab bar; every owner page must fit 360×800 and 390×844 without
horizontal page scrolling, with controls at least 44px, 16px text fields (so iOS does not zoom) and
enough bottom padding that the tab bar never covers content. The design system in `app/globals.css`
owns those rules; `tests/browser/phone-width.test.ts` walks the pages at both sizes (#276).

### Phone (`mobile/`)
Expo Router screens: `sign-in`, `queue`, `draft/[id]`, `profile`. Design rules that matter:
- Native modules (Google, Apple, Microsoft auth session, notifications, media library) are
  `require`d **lazily inside try/catch**, so Expo Go and Jest still start. Expo Go cannot contain
  these modules, so those buttons are hidden there; email-code and demo sign-in work everywhere.
- The app talks only to the API, which must stay additive: installed apps can't be upgraded on
  demand. `GET /api/mobile/config` carries `minimumVersion` for a forced-update screen.
- Public settings (`EXPO_PUBLIC_*`) are read when Expo starts, from *its own* environment.
- Sharing: download the PNG through the media route to the cache, copy the caption, open the share
  sheet, then ask "Did you post it?" and mark `shared`. Save to Photos is optional (add-only).
- Push: the worker sends "posts ready" (Expo push over `fetch`, recorded in `push_deliveries`); the
  app registers its token, refreshes on launch, unregisters on sign-out, and deep-links to a queue.
  Registration, the toggle and sign-out run through one serialized controller with a pending-cleanup
  record (see [features.md](features.md#phone-notifications-89)).
- Email: the same worker tick emails the owner once per business and period ("N posts are ready"),
  to the primary verified address, with a link to the web approval queue and an account-page
  opt-out ([features.md](features.md#weekly-your-posts-are-ready-email-275)).
- Builds: development builds and Android APKs through EAS ([android-release.md](android-release.md)).

## 6. Integrations and external services

| Service | Use | Status |
| --- | --- | --- |
| Postgres, Redis | data, job delivery | live |
| OpenAI / OpenRouter | captions, brand voice | built, used with fakes in tests; no live run in CI |
| Resend | sign-in codes (`lib/email.ts`, fake outbox in dev/tests) | **live and verified** (sender `noreply@praiseloop.ca`) |
| Have I Been Pwned range API | breached-password check (#286); k-anonymity, only the five-hex SHA-1 prefix leaves the server | built; on by default in production, off in dev/tests, fails open; no key or dependency |
| Zoho Mail | `admin@praiseloop.ca` for vendor and service sign-ups and replies; an alias on the owner's mailbox, not a mailbox of its own (added 2026-12-24) | **live**; MX/SPF/DKIM for the root domain are Zoho's, Resend sends from the `send`/`rsend` subdomains and `resend._domainkey`; the root domain may have only one SPF record |
| Cloudflare Tunnel | reaches the home server; the `praiseloop-dev` tunnel serves the dev environment at `dev.praiseloop.ca` (all paths to `http://praiseloop-web:3000`, 404 for any other host) and runs as its own cloudflared stack on the shared `edge` Docker network; the app stack (`docker-compose.standalone.yml`, for Dockhand) deliberately does not contain it | tunnel, DNS and routing created; the tunnel's public hostname must point at `praiseloop-web:3000` once its stack is up. A Cloudflare custom rule blocks every request to that host that is not from the home IP, except `/api/mobile/*` (the phone's bearer-token API) and `/api/public-media/*` (images Meta fetches when posting); the exact rule is in [development.md](development.md#cloudflare-access-rule-for-devpraiseloopca). If the home IP changes the web side locks out until the rule is edited. `NEXTAUTH_URL` is `https://dev.praiseloop.ca`; `app.praiseloop.ca` is reserved for production and not set up |
| Expo push | "posts ready" notifications | built; needs EAS project id, APNs/FCM, a device test |
| Google OAuth (web) | sign-in | **live and verified** |
| Google native, Apple, Microsoft | phone sign-in; Apple and Microsoft also on web | built, tested with local keys only, never run live |
| Direct Meta publishing | direct Instagram/Facebook posting (#234), not offered yet | feasibility checked 2026-11-05; stub and fake adapter built behind the existing `SchedulerAdapter`; OAuth connect/disconnect, encrypted Page tokens and one target per business built; **worker publishing, the JPEG variant and the `/connections` setup screen built and tested with a fake client**; live Graph client built 2026-12-09; **first live Facebook Page post passed on dev 2026-12-24** in Meta's Development mode, Instagram not tested live; app review and business verification are owner tasks |
| Google Business Profile | review sync (#46) | shipped; live test passed 2026-11-27; off unless `GOOGLE_REVIEW_SYNC=1`; live REST client, owner connect/location picker/status UI and worker schedule built; paid plans only |
| Google Business Profile | performance metrics on the Results card (#323) | shipped; storage, worker tick, offline client and the daily chart built behind `GOOGLE_PERFORMANCE_SYNC=1` (also needs `GOOGLE_REVIEW_SYNC=1`); owner live test passed on dev (all four metrics, data one day behind) |
| Google Business Profile posts | local posts (#312) | "Post to Google" button, route and worker step built and tested with a fake; off unless `POSTING_MODE` is set; no live post yet; see [integrations.md](integrations.md#google-business-profile-posts-312--checked-2026-11-29) |
| Apify | owner's own Google reviews, removable stopgap (#232) | client proven with one live run; full flow tested with the fake adapter only; hidden without `APIFY_TOKEN`; Google can block scraping at any time |

### Direct Meta publishing (#234): feasibility, 2026-11-05

Direct Instagram and Facebook Page publishing (#234) is the only automatic route left after the
2026-11-27 removal. Through Facebook Login for Business, the gate passes but remains owner-blocked
on Business Verification and App Review (#263); the Meta app exists in Development mode. The shared `SchedulerAdapter` is the
provider seam: a `MetaSchedulerAdapter` and a fake adapter exist, the live client fails closed,
and the OAuth connect/disconnect backend, encrypted Page tokens and one target per business are
built. Worker publishing is in `lib/services/postingWorker.ts`: the documented gate is
`POSTING_MODE` (with `BUFFER_POSTING_MODE` as a fallback), the provider is fixed on the claim when
the owner schedules, plan, ownership and target state are re-checked under the claim lock, and
Instagram's create-container → commit-id → publish flow resumes from the container id instead of
double-posting. The deterministic JPEG variant lives in `imageRenderer.ts` and is served by the
tokenized public route as `.jpg`. With no app credentials the `/connections` screen fails closed
to "not available yet", onboarding and the posting banner point owners at the phone share sheet,
and the plan/account copy says automatic posting is planned. The live Graph client is built and
offline-tested (2026-12-09), and it published one owner-approved post to a real Facebook Page from dev on
2026-12-24; Instagram has not been tested live. The dated findings, permissions,
token lifetimes, media rules, rate limits and sources are
in [integrations.md](integrations.md#direct-instagram-and-facebook-publishing-234--checked-2026-11-05).
Two findings shape the implementation: Instagram accepts only a public **JPEG** (the renderer writes
PNG, so a JPEG variant is needed), and Meta's docs disagree on whether the Instagram container
endpoints take the Page token or the User token, to be settled by a live Instagram test.

## 7. Feature status

| Area | State | Issues |
| --- | --- | --- |
| Weekly generation, approval, slots, branding, CSV import, onboarding | shipped | #9, #24–#28, #30, #43–#45 |
| Plans/entitlements, plan page, public plans page | shipped; paid web plans through Stripe checkout | #94, #133, #134, #223 |
| Subscription tables, provider interface, fake checkout, cancel on deletion | built; no real provider event in tests beyond fixtures | #219, #220 |
| Stripe web checkout, webhook and customer portal | built; Stripe test-mode run **not run** (webhook secret not configured) | #223 |
| Email-code, Google, linked methods, profile (web + phone), delete account | shipped | #149–#151, #156, #157, #93 |
| Invite-only sign-up (pilot gate) | shipped; production sets `SIGNUP_MODE=invite` | #195 |
| Phone queue, detail, share sheet, Save to Photos, new version | shipped; device runs pending | #86, #87 |
| Web share sheet and desktop save+copy with Meta/instagram links | shipped; desktop device check pending | #274, #311 |
| Results page (posts, reviews over time, daily Google chart) | shipped; "On Google" daily series behind `GOOGLE_PERFORMANCE_SYNC`, owner live test passed; one-line summary on This Week, Past view in Schedule, phone bar has four tabs | #322, #323, #330 |
| Demo owner picker, dev seeder | shipped | #129, #154 |
| Brand voice from a website (Pro) | shipped | #97 |
| Microsoft sign-in | shipped; never run live | #158 |
| Sign in with Apple | phone + server shipped; web shipped (Services ID + `.p8` client secret); never run live | #92 |
| Native Google sign-in, push notifications | shipped; **need a development build and a device** | #85, #89 |
| Weekly "your posts are ready" email | shipped; one per business and period, account opt-out, fake transport in tests | #275 |
| Posting-day reminder email | shipped; one per business and local day on its existing posting slots, account opt-out, link to the approved card; email-only (no web push) | #310 |
| Android APK release pipeline | merged; not yet run | #190 |
| Google Business Profile local posts | feasibility + offline client only (#312 part 1); no owner action, route, worker call or live post | #312 |

| Apify Google reviews stopgap | built; client proven with one live run, full flow not yet run live; hidden without `APIFY_TOKEN` | #232 |
| Google Takeout review import | built; format confirmed on a real export (2026-11-25) | #233 |
| Business tier | planned, see [billing.md](billing.md) | #222, #225 |
| Store subscriptions, VPS, pilot hosting, store accounts | not started / owner tasks | #95, #98, #90, #91 |
| Privacy, terms and support pages | on the `praiseloop.ca` website; the app links and redirects there | #262, #292 |
| Email + password | web sign-up (verified email), sign-in, reset, change and signed-in set-password shipped; breached-password check with fail-open behind `PASSWORD_BREACH_CHECK`; phone bearer route shipped, **phone UI not built** | #159, #286 |

Open work and blockers are tracked in GitHub issues; this table is a snapshot.

## 8. Cross-cutting rules (what reviewers will check)

1. **One implementation per rule.** Sign-in linking, plan limits, the draft lifecycle and media
   deletion each live in one module; add to it rather than copying.
2. **Enforce on the server, on every write path.** A UI gate is not a gate. Check entitlements on
   *each* endpoint that writes the gated thing (e.g. brand voice: learn, manual save), and decide what
   happens to existing data after a downgrade (keep the ability to *remove* it).
3. **Fail closed.** Missing config makes a feature unavailable (hidden button, 401, clear error), never
   a crash or a silent fallback. Live provider clients stay closed until access is approved.
4. **Untrusted input is bounded everywhere.** For anything fetched from or sent by a stranger:
   resolve and verify, then connect to the verified address; bound size, redirects and time
   *including DNS*; parse in linear time (no regex that scans ahead from every character); treat
   the content as data in prompts; never log it.
5. **Secrets and privacy.** No secrets in the repo or logs; sanitized error codes; tests use
   synthetic data (`@example.invalid`). Account deletion removes everything and keeps nothing.
6. **Idempotent and retry-safe background work.** Outbox rows, leases and unique keys, so a restart
   or a duplicate delivery changes nothing.
7. **Never auto-post.** Approval is explicit; sharing is owner-reported.
8. **Document decisions.** New dependency, provider or architectural change: add an entry to
   [decisions.md](decisions.md) with the reason and, for external services, dated sources.

### Lessons from review (mistakes that were caught more than once)

- *Shared files.* Rendered images can be referenced by more than one row/owner and older versions
  stay on disk. Deleting data must remove only files nothing else references, sweep superseded
  versions, and cope with work still in flight (a render that finishes after the draft is gone).
- *Per-app identifiers.* A provider's `sub` can differ per client id; pick the identifier that is
  stable across your clients (`oid` for Microsoft) before you build linking on it.
- *Races in client state.* Async responses must be tied to the entity that started them (switching
  business mid-request); keep per-entity state; don't reload a whole form to refresh one field;
  serialize operations that touch the same server record (push register/unregister).
- *Cleanup that can fail.* If an unregister/cleanup can fail offline, persist the intent and retry,
  and make the retry work when a different owner is signed in.
- *Tool behaviour claims.* Check what a CLI or library actually does before writing docs about it
  (e.g. `eas init` cannot write a project id into a TypeScript config).
- *Environment reach.* Expo only sees its own environment; GitHub Actions variables don't reach
  EAS cloud builds; compose services only get what the compose file passes.

## 9. How to change things

- **New API route**: file under `app/api/...`, export handlers wrapped in `ownerRoute`, put logic in
  `lib/services/`, add it to `OWNER_WIDE_PATHS` if it isn't business-scoped, and extend
  `tests/integration/authorization.test.ts` only if it must be public. Keep phone-facing changes additive.
- **New table/column**: a numbered migration, an issue, tests, and a check of the dev seeder
  (`scripts/dev-seed.ts`, `scripts/seed/`, `sample-data/`; `tests/integration/dev-seed.test.ts` fails if the
  seeder no longer runs).
- **New sign-in provider**: verifier in `lib/<provider>IdToken.ts` modelled on Apple/Microsoft
  (RS256 only, issuer, audience from env, local-key tests), a route under `app/api/mobile/session/`,
  go through `signInWithIdentity`, decide explicitly whether its email may link, allow-list the
  public route in the authorization test.
- **New plan limit**: add to `entitlements.ts` for both plans, the display helpers
  (`lib/planComparison.ts`), the tests, and gate every write path.
- **New phone screen/module**: lazy-require any native module, keep logic in small pure modules
  with jest tests, handle 401 through the session provider, and keep the screen working without the
  module.
- **New env variable**: `.env.example`, both compose files (web/mobile service as needed),
  `docs/development.md`, and fail closed when unset.
- **Tests**: write the failing test first. Plain `assert` scripts in `tests/unit`,
  `tests/integration`, `tests/browser` or `tests/e2e` ([AGENTS.md](../AGENTS.md) says which); phone tests are jest
  under `mobile/__tests__`. `npm test` needs `TEST_DATABASE_URL` and `TEST_REDIS_URL`.
  Run `npm run lint && npm run typecheck && npm test`, and `cd mobile && npm run typecheck && npm run lint && npm test`.

## 10. Working agreements

- One PR per issue, `Closes #n` (or `Refs #n` for partial work), tests required, no dependency
  upgrades unless asked, squash merge is disabled (`gh pr merge --rebase`), linear history.
- The `master` ruleset requires **all review threads resolved**. Automated Codex review leaves
  threads; answer each with what changed (or why not) and resolve them before merging.
- Work happens in a git worktree on its own branch, never in the main checkout.
- Never merge, tag or release unless asked. Never print or commit secrets.

## 11. Known gaps and decisions still open

- **Owner setup not done**: Microsoft Entra app, Apple developer account and keys, Expo/EAS and
  Firebase for push, hosting/domain for the pilot (#90, #91).
- **Apple-only owners** can now set up a business on the web with Apple sign-in (#92); the phone
  still has no setup flow. Linking Apple from a signed-in session remains the API/phone path, and a
  phone-to-web session handoff is still the convenient follow-up.
- **Store subscriptions** (#95) and a VPS (#98) are not started; paid web plans come from Stripe
  checkout (#223) and Business pricing is still open (#222).
- **Replies to Google reviews** (#96) need a decision on the write API before any code posts.
- **Web push follow-up (#310):** the service worker exists only for installability and does not handle push, so posting-day reminders are email-only. Push would need a service-worker change and an owner opt-in.
- **Manual checks never run on hardware**: native Google/Apple/Microsoft sign-in, web Apple sign-in and Apple domain verification, push, Save to
  Photos and the Instagram/Facebook share behaviour (#85–#89, #92).
- **Automatic posting (#234, #263)** is not offered yet. Direct Meta publishing is built in the
  code and published one supervised Facebook Page post from dev on 2026-12-24. It waits on Business
  Verification and App Review, which have not been applied for, and on a live Instagram test. `POSTING_MODE` defaults to `off` (with `BUFFER_POSTING_MODE` as a fallback),
  `/connections` says "not available yet", and the plan and account pages say "planned". Owners
  post approved drafts from the phone share sheet. The Buffer integration was removed on
  2026-11-27 and is recoverable from git history.
- **Google sign-in on the phone** needs a development build, not Expo Go (native module), plus an
  Android-type OAuth client with the signing key's SHA-1; the `EXPO_PUBLIC_*` values are already passed
  through compose.
- **Email + password** (#159, #286) is shipped on the web, including a signed-in set-password
  action and the breached-password check. The phone bearer route exists but the phone form is still
  parked with the native app. Configuration is `NEXTAUTH_URL`, the existing email transport and the
  optional `PASSWORD_BREACH_CHECK` switch (on in production, off in development and tests).
