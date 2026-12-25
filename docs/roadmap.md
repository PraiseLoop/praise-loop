# Roadmap: what is built, what is next

This is the file to read when someone asks "what's next?". It is a snapshot, not a
promise: the GitHub issues are the source of truth for scope and acceptance criteria,
and this file says which ones to take, in what order, and what is waiting on the owner.
**Update it in the same PR that finishes or reshapes an item** (see the last section).

Last updated: 2026-12-24 (first live Facebook Page post passed on dev in Meta's Development mode, after the worker was given the Meta settings, #263, #339; Instagram, Business Verification and App Review remain; #263 moved from not-pursued to the next owner task after the live Meta Graph publishing client landed, #336, and its issue now carries the "Current state" checklist; live Meta Graph publishing client built and offline-tested against the documented REST endpoints; the unconfigured client still fails closed, #234; This Week split into This Week / Results / Schedule → Past, daily Google chart with a metric switch, four-tab phone bar with Brand in the profile menu; Expo app follow-up deferred, #330; the Results route test now compares against today instead of the fixed November instant it was written with, which made CI fail once the calendar moved on; Google profile performance shipped and the owner live test passed on dev (89 days of all four metrics, data one day behind), #323; Results card built on This Week with a period switch, #322; results plan: Results card, Google profile performance and a tracked link, #322, #323, #324; Google Business Profile posts feasibility checked and offline client built, #312 part 1; posting-day reminders built on the owner's posting slots with a card link and opt-out, #310; desktop Post now saves the image, copies the caption and links to Meta Business Suite and instagram.com, #311; Buffer removed and automatic posting shown as planned, #29; output plan: share sheet with reminders and a desktop fallback, Google Business Profile posts as the first automatic channel, Meta parked, #310, #311, #312, #313; review-text reuse question closed and sync moved to built, #46; owner Google live test passed on dev, reconnect clears old sync stats and the dev seed no longer fakes a connection, #46; Google Business Profile worker schedule built and review sync marked shipped, #46 part 3; API access approved, live client and the owner connect/location picker/status UI built, #264, #46; CI triggers the dev stack redeploy after images are pushed; demo accounts reset on dev deploys, #300; Google Takeout format confirmed on a real export, #233; website privacy policy: real backups and Apify, no lawyer review; legal pages: the app links to praiseloop.ca, #292; public privacy, terms and support pages, #262; set a password while signed in and breached-password check, #286; sign out of all other devices, #285). Trackers: #225 (billing and the paid pilot), #271 (owner
approvals, order and costs), #99 (native app, parked).

**Current strategy: validate on the web first, for $0** (decided 2026-11-10, see
[decisions.md](decisions.md) and [mobile-plan.md](mobile-plan.md)). Pilot owners use the web
app on their phones. Nothing that costs money (Apple, Google Play) or only serves the native app
is worked on until the web pilot shows owners use and pay for PraiseLoop.

## Where we are

Built and on `master`:

- **Core pipeline:** review import (CSV, Apify fetch, Google Takeout file, format confirmed
  on a real export 2026-11-25, #233), quote selection,
  weekly generation with quotas, rendered images, approval queue, draft lifecycle.
- **Google review sync (#46):** connect a location on the Reviews page, syncs every few hours,
  paid plans, behind `GOOGLE_REVIEW_SYNC`.
- **Accounts:** Google, email-code, Microsoft and email+password sign-in; Sign in with Apple on
  the phone and the web (web needs owner keys, #268); mobile bearer sessions; account deletion;
  invite-only sign-up gate (`SIGNUP_MODE`, `INVITED_EMAILS`, #195); password reset and change
  with session invalidation (#159); a signed-in set-password action with step-up and an
  optional breached-password check (`PASSWORD_BREACH_CHECK`, #286); a best-effort
  new-sign-in alert email with a per-owner/per-method rate limit (#260); "Sign out of all
  other devices" on `/account` with step-up confirmation (#285); a weekly "your posts
  are ready" email per business with an account opt-out (#275); and posting-day reminder
  emails on the owner's existing posting slots, with a link to the approved card and an
  account opt-out (#310).
- **Billing:** plans, entitlements, Stripe checkout, webhook and portal (test mode works
  end to end on dev), Business tier, paid automatic posting.
- **Posting:** direct Instagram/Facebook publishing (#234): connect backend, worker
  publishing with a resumable Instagram flow and a JPEG variant, token-aware needs-reconnect
  marking, the setup UI on `/connections`, and the live Graph client (one live Facebook Page post passed on dev, 2026-12-24).
  It is **not offered yet** (#263). Buffer was
  removed on 2026-11-27. Onboarding asks for no posting connection. Approved drafts post from
  a browser through the Web Share API (#274): download + copy fallback where files can't be
  shared, "Did you post it?" confirmation, and the owner-reported `shared` status. On a computer
  it skips the share sheet: one **Save image & copy caption** button, links to Meta Business
  Suite and instagram.com, then the same question (#311).
- **Phone app (native, parked):** sign-in (Google, email code, Microsoft, Apple), weekly
  queue, share-sheet posting, push registration, profile. Built and tested with mocks; never run
  on a device. Parked under the web-first strategy. Queue and draft
  screens have React Native Testing Library component tests (#86).
- **Web-first validation:** the web app is installable on phones from the browser
  (manifest, icons and an Add to Home Screen hint, #273), so validation needs no
  app-store accounts. The manual install check on a real iPhone and Android phone
  is not run yet. A no-cache service worker exists only for installability; it
  never caches owner data or media and does not handle push.
- **Web on phones:** every owner page fits 360×800 and 390×844 with no horizontal page
  scrolling, 44px controls, 16px text fields and tab-bar clearance; the browser test
  (`scripts/test-phone-width-browser.ts`) walks them at both sizes (#276).
- **Results page (#322, #323, #330):** This Week now has one compact results line
  linking to /results. The /results page owns the full owner-scoped card: posts
  made/approved/posted, new reviews, the rating trend (only with 3+ reviews on each
  side) and reviews turned into posts. This month / Last month / All time use the
  business timezone; only owner-confirmed `shared` posts count as posted. "On Google"
  is one daily bar chart with a Profile views / Website clicks / Directions / Calls
  tab switch, period totals, a text alternative and marigold dots for days a post
  went out. Google is absent for Free/lapsed owners or without a connection (the
  own numbers remain, with a connect invitation while the Google switch is on). The
  daily series is filled by the worker (90-day backfill, then daily, one day behind)
  behind `GOOGLE_PERFORMANCE_SYNC`, which also needs `GOOGLE_REVIEW_SYNC`; the owner
  live test passed on dev. No new integration or schema change;
  #324 (a tracked link) is a later addition, and a monthly results email can reuse
  the same numbers.
- **This Week and Schedule split (#330):** This Week keeps only the posting banner,
  the one-line results summary and the posts needing action. Scheduled posts sit in
  Schedule → Upcoming; Posted and Skipped (with Bring it back) sit in Schedule →
  Past (`?view=past`, newest first). Desktop nav: This week, Results, Schedule,
  Reviews, Brand; phone bar: the first four, with Brand in the profile menu. The
  Expo app's matching split is **deferred** — native work stays parked under the
  web-first strategy (#99).
- **Legal and support pages:** one copy, on the `praiseloop.ca` website. The app links there from
  the landing/sign-in, plans and account pages and redirects its old `/privacy`, `/terms` and
  `/support` paths (#262, #292).
- **Dev environment:** Dockhand stacks, Stripe CLI forwarder, supervised draft-mode test
  guide in [development.md](development.md).

## Next, in order

Take the first item that is not blocked. Each is one PR per issue (see CONTRIBUTING.md).

**Showing owners results (decided 2026-11-30, see decisions.md):** owners see what PraiseLoop
did and what came of it, from data we already have first, then Google, then our own link.
Instagram and Facebook post stats need Meta approval and are not pursued. The Results page
(#322, #323) and the This Week / Results / Schedule → Past split (#330) are built; #324
below adds the tracked link.


**Getting posts out (updated 2026-12-09, see decisions.md):** owners post through the phone
share sheet; PraiseLoop makes that quick and reminds them. Automatic posting comes first through
Google Business Profile posts, which need no Meta approval. Direct Instagram/Facebook publishing
(#234) is fully built, including the live Graph publishing client (#336), and the owner decided
on 2026-12-09 to pursue Meta approval: #263 is the next owner task, and its "Current state"
section is the exact answer to "what is next" for automatic posting.

1. **#312 Google Business Profile posts:** part 1 done 2026-11-29: feasible. The v4 local
   posts endpoint is live, the `business.manage` scope owners already grant covers it, and an
   offline client (`createLocalPost`, `getLocalPost`) is built. Unconfirmed: the caption length
   limit, the quota, and whether Google's profile photo rules apply to post images (see
   [integrations.md](integrations.md#google-business-profile-posts-312--checked-2026-11-29)).
   **Next, part 2:** a "Post to Google" button on approved posts for paid plans, status shown
   on the card, then an owner-approved live test. The first automatic posting feature.
2. **#324 tracked PraiseLoop link:** a per-business link (small page or redirect) that counts
   taps without cookies, for the Instagram bio and Facebook captions. Open questions in the issue.
3. **#234 direct Instagram/Facebook publishing:** built, and the development-mode live test passed
   for a Facebook Page on 2026-12-24
   ([results](integrations.md#first-live-facebook-post--2026-12-24)). Remaining: a live Instagram
   post, then Business Verification and App Review (#263). The `/connections` intro still says
   automatic posting isn't available even when posting is on; change it when this is offered. #313, a Meta-approved posting service, stays parked as the
   fallback if pilot owners find the share-sheet paste step too much.
4. **Parked until the web pilot is validated:** the native app's device checks and store
   release (#85, #86, #87, #89 device runs; #270), the phone password sign-in UI (#286, bearer
   route already exists), #95 store subscriptions, and every paid approval (#265 Apple, #266
   Google Play). The native code stays on `master` and keeps passing CI; don't add native-only
   features. The Expo app's This Week / Results / Past split from #330 is deferred with this
   work; its queue/profile screens stay as they are.
5. **#98 move production to a VPS** and **#96 AI review replies:** post-MVP.
6. **#310 follow-up:** posting-day reminders are email-only. Web push is parked: the
   service worker exists only for installability and does not handle push.

## Owner tasks (agents do not do these)

The full ordered list with steps and costs is **#271**. In short:

- **Now (free, needed for the web pilot):** #262 privacy, terms and support pages (the public URLs are `https://praiseloop.ca/privacy/`, `/terms/` and `/support/`, served by the separate `praiseloop.github.io` repo; see the legal-pages item below); #78 last
  Google sign-in check; #90 production hosting; the invite-gate env below.
- **Optional during validation (free, slow):** #222 Stripe account, CAD product and tax setup
  (Business price stays unset until then).
- **Next up (decided 2026-12-09):** #263 Meta verification and App Review. The Meta app is created
  and set up on dev, and step 5 passed for Facebook on 2026-12-24. Next: link an Instagram
  professional account and repeat step 5 for Instagram, record the App Review screencasts, then
  start Business Verification. A Facebook-only App Review is a possible
  smaller first step; its draft and blockers are in [meta-app-review.md](meta-app-review.md).
- **Parked until validated:** #261 individual/organization and D-U-N-S, #265 Apple ($99 USD
  a year), #266 Google Play ($25 USD once), #267 push credentials, #268 Sign in with Apple
  setup, #270 store listings and testing, #269 Microsoft publisher verification.
- **Deployment of the invite gate:** `SIGNUP_MODE=invite` and `INVITED_EMAILS=...` must be set
  on every environment that should be gated (dev stack and production). The default is
  `open`, so nothing is gated until they are set. Redeploy with an image pull after each
  merge to `master` (CI now triggers the dev stack's Dockhand webhook after the images are pushed;
  confirm on the first merge that the dev stack pulls the new image, see development.md);
  migrations run on start (latest at time of writing: `034`).
- **Google review sync on production (#46):** set `GOOGLE_REVIEW_SYNC=1` and `GOOGLE_TOKEN_KEY`,
  and add `https://app.praiseloop.ca/api/google/callback` to the production Google OAuth client.
- **Legal pages live only on the website (decided 2026-11-14 and 2026-11-23, #292).** `praiseloop.ca`
  is a static GitHub Pages site from `PraiseLoop/praiseloop.github.io`. Give Meta, Google and
  Stripe `https://praiseloop.ca/privacy/`, `/terms/` and `/support/`. Support contact is
  `hello@praiseloop.ca`; privacy requests go to `privacy@praiseloop.ca`. The app no longer has its
  own copy, so wording changes happen in the website repo. Done there on 2026-11-24: the privacy
  policy states the real backups (the whole server is backed up weekly and two are kept, so deleted
  data can survive about two weeks; there is no separate database backup and `ops/backup.sh` is
  not scheduled) and lists Apify. The owner decided against a lawyer review, so those markers are
  gone. Done on 2026-12-25: Meta publishing, password sign-in with the breached-password check
  and the Resend emails. Still to do there: once #342 is live, state the 7-day limit on stored IP
  addresses, and update billing when Stripe goes live (#222).
- **Demo reset on dev deploys (#300):** in the dev stack's environment set `DEMO_SEED=1`,
  `DEMO_SEED_HOSTS=dev.praiseloop.ca` and a `DEMO_SEED_PASSWORD` of 12+ characters (keep it out of
  chat and the repo), confirm `APP_ENV=dev`, then redeploy. The `seed` container's log should show
  `demo_seed_complete`. Never set these on production. See development.md.
- **Housekeeping on the dev stack:** delete the old Stripe dashboard webhook endpoint for
  `dev.praiseloop.ca` (it causes 403s; the CLI forwarder replaces it), and regenerate any
  Dockhand webhook secret that was ever pasted into a chat.
- **Recheck on dev:** onboarding step 3 Back and Save & exit (#246 root cause was not
  reproduced; tell an agent if they still fail).
- **Web pilot phone walk (#273, #274, #276):** on a real iPhone (Safari) and Android phone
  (Chrome) against `dev.praiseloop.ca`: add PraiseLoop to the home screen and confirm it opens
  standalone on the queue; post an approved draft through the share sheet with Instagram and
  Facebook installed and note what each app does with the image and caption; walk the owner
  pages and note anything the headless phone-width test cannot see (keyboard, safe areas, iOS
  zoom). The code and automated tests are done; none of this hardware check has been run.
- **Desktop walk (#311):** on a computer, use Save image & copy caption on an approved draft and
  check the saved PNG, copied caption, both links and the Did you post it? question. Not run.
- **Weekly email on first deploy (#275):** it looks back 14 days, so an owner may get one email
  per recent finished week that still has drafts waiting, once.

## Hard rules for whoever picks the next item

- Nothing auto-posts. No live provider call (Meta, Google) without the owner's say-so;
  fakes in tests.
- No secrets in the repo or in chat; synthetic data only (`@example.invalid`).
- Merge only when asked; the owner has said "merge when CI is green" per batch, so ask again
  for a new batch.
- For delegated builds (OpenCode) check: did it finish, does `npm run test:browser` pass (it is
  not part of `npm test`), and does the `package.json` test chain conflict after earlier merges.

## Keeping this file current

When a PR finishes an item here, change this file in that PR: move the item out of "Next",
add anything new it unblocked or left behind (a follow-up, an owner task, a deploy step),
and bump the date. If an item only exists in a chat or a PR description it will be lost, so
add it here or open an issue and link it. Also keep the tracker checklists on #225 and #99
roughly in step; they are coarser than this file.
