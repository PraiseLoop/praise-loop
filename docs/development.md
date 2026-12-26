# Development and operations

Setup beyond the [README](../README.md) quickstart: container workflows, configuration, migrations, tests, the worker and deployment.

## Quickstart — all containers (development, hot reload)

```bash
cp .env.example .env
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
```

Later runs only need `up`; add `--build` after changing `Dockerfile.dev`.

The dev override runs `next dev` and mounts the repository into the
migrate/web/worker containers as uid/gid 1000 (the image's `node` user), so
files they write stay owned by you. Rendered media goes to `./private-media`
instead of the `generated_media` volume.

Startup order is `deps` → `migrate` → `web`/`worker`. `deps` keeps the shared
`node_modules` volume in sync with `package-lock.json`, running `npm ci` only
when the lockfile changed, so pulling new dependencies needs no rebuild or
volume reset. If the stack is already running when dependencies change, run
`up` again and then `restart web worker`. Migrations run from the mounted
source, so new migration files apply on the next `up`.

### Troubleshooting

- **`password authentication failed for user "postgres"`**: the
  `postgres_data` volume keeps the password it was first initialized with;
  later `POSTGRES_PASSWORD` changes are ignored. Reset it to match `.env`
  (keeps data):
  `docker compose exec postgres psql -U postgres -c "ALTER ROLE postgres PASSWORD '<POSTGRES_PASSWORD>'"`
- **`Module not found` / `Cannot find module` after a pull**: run `up` again so
  `deps` resyncs, then restart web/worker. As a last resort,
  `docker compose -f docker-compose.yml -f docker-compose.dev.yml down` and
  `docker volume rm praise-loop_node_modules`.
- **`Permission denied` on `.next/`, `public/` or `private-media/`**: files left
  root-owned by older containers; `sudo chown -R $USER:$USER .` once.

## Phone app in the dev stack

`docker compose -f docker-compose.yml -f docker-compose.dev.yml up` also starts a
`mobile` service: the Expo dev server for the phone app in `mobile/`, so it comes up
with the web app and worker. Watch its logs for a QR code and an `exp://<LAN address>:8081`
URL. On a phone on the same Wi-Fi, install **Expo Go** (App Store or Google Play), scan the
QR code (or enter the URL under "Enter URL manually"), then see the demo flow below to sign in.

- It runs on the **host network** (Linux; Docker Desktop on macOS/Windows does not support
  that) so it can detect the LAN address a phone reaches. Set `DEV_LAN_IP` in `.env` to
  override the detected address (several networks, a VPN). The app is pointed at
  `http://<LAN address>:3000` automatically.
- Dependencies install into `mobile/node_modules` on first start and again whenever
  `mobile/package-lock.json` changes. Source edits reload on the phone.
- The service waits for the web container to be healthy. To skip it, add
  `--scale mobile=0` to `up`.
- Port 8081 must be free. If you start Expo by hand (`npm start` in `mobile/`) at the same
  time, stop it first or set `MOBILE_PORT` in `.env` for one of them.
- A firewall may block the phone from reaching ports 3000 and 8081. On Fedora with
  firewalld, allow them for your network (for example `sudo firewall-cmd --add-port=8081/tcp
  --add-port=3000/tcp`, which lasts until reboot).
- Expo Go covers the demo flow. Native Google, Apple and Microsoft sign-in and push
  notifications need a development build (#85, #89, #92, #158); push also needs the EAS
  project id and APNs/FCM credentials listed in `mobile/README.md#push-notifications`,
  Apple needs iOS 13+ and `APPLE_CLIENT_ID` on the server, and Microsoft needs
  `MICROSOFT_CLIENT_ID` on the server plus `EXPO_PUBLIC_MICROSOFT_CLIENT_ID` in the
  app; a button stays hidden elsewhere. Web Apple sign-in is separate and needs
  `APPLE_WEB_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY`
  (all four, or the button is hidden). Expo only sees variables in its own environment, so the
  dev compose stack passes the `EXPO_PUBLIC_*` values from `.env` to the `mobile` service
  (`EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` defaults to `GOOGLE_CLIENT_ID`); restart the `mobile` service
  after changing them. For phone Google sign-in the server must also accept the web client id:
  put it in `GOOGLE_ANDROID_CLIENT_ID` (or `GOOGLE_IOS_CLIENT_ID`).

## Demo flow with synthetic data

The phone flow can be walked end to end without Google OAuth, an OpenAI key or a
review provider. It is a development-only path; a production build (`next start`)
answers 404 for the demo sign-in even if the flag is set.

1. Put the flag in `.env` (it stays blank in `.env.example`):

   ```
   MOBILE_DEV_AUTH=1
   ```

2. Start the development stack and seed the demo owner:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build
   docker compose exec web npm run dev:seed
   ```

   On the host (Node 22, `DATABASE_URL` from `.env` pointing at `localhost`) run
   `npm run dev:seed` instead. It needs no OpenAI, OpenRouter or Google
   credentials. What it creates:

   | Owner | Plan | Businesses |
   | --- | --- | --- |
   | `dev-owner` (`demo@praiseloop.invalid`) | Pro | Copper Kettle Café (21 reviews, 7 drafts) |
   | `dev-owner-business` (`demo-business@praiseloop.invalid`) | Business (seeded web subscription) | Hespeler Powder Coating (24 reviews, 6 drafts) |
   | `dev-owner-free` (`demo-free@praiseloop.invalid`) | Free | Harbour Bike Repair (17 reviews, 3 drafts) |
   | `dev-owner-email` (`demo-email@praiseloop.invalid`) | Free | None; an email-only owner for walking email sign-in |

   Each business has its own timezone and branding. The reviews (ratings 1 to 5
   across several months) are loaded from `sample-data/csv/` through the same
   import code as the app's CSV upload. Drafts cover every status: `draft`,
   `approved`, `shared`, `archived` and `failed` (a failed generation has a quote
   but no caption or image). Images are rendered locally, with the watermark on
   the Free owner's. The Pro owner also gets a synthetic push token. No Google
   connection is seeded: the owner connects a location through the reviews page.
   The current week's generation period is reserved so the worker does not add more.
   The fake push token may make the worker contact Expo once; Expo rejects it and
   the token is dropped.

   The seed is idempotent. Running it again replaces only the four demo owners'
   businesses (and everything under them, plus their images) and leaves other
   owners alone; ids change, content does not. To reset, run it again. To remove
   the demo data, delete those owners' businesses, or drop the dev database
   volume. Edit `scripts/seed/fixtures.ts` and `sample-data/csv/` to change what
   is seeded.

   The seed refuses to run unless `MOBILE_DEV_AUTH=1` in a non-production
   process and `DATABASE_URL` points at `localhost`, `127.0.0.1`, `::1`, a Unix
   socket or the Compose service name `postgres`.

3. Run the app on a phone with Expo Go. `localhost` points at the phone, so use
   the machine's LAN address:

   ```bash
   cd mobile
   npm ci
   EXPO_PUBLIC_API_BASE_URL=http://192.168.1.20:3000 npm start
   ```

4. On the phone, tap the demo button for the owner you want: **Pro demo owner**
   (Copper Kettle Café), **Business demo owner** (Hespeler Powder Coating),
   **Free demo owner** (Harbour Bike Repair, with the watermark and the Free plan
   limits) or **Email demo owner** (no businesses; walks the email-only account).
   Each button creates a normal bearer session for that seeded owner. Approve a
   post, then open the approved one and tap **Post** to open the share sheet. The
   caption is copied to the clipboard; answer “Did you post it?” to record
   `shared`.

5. On the web, open `http://localhost:3000` and use the same four buttons under
   the sign-in options. They create the ordinary web session cookie for the
   chosen owner and go to `/approval`, so This Week, Plan and Brand can be used
   with the seeded data and no Google account. The buttons appear only when the
   server reports dev sign-in enabled; otherwise the route answers 404 and the
   page shows nothing.

   The same flag and production guard apply to the phone and the web. The
   bearer route is `POST /api/mobile/session/dev` and the cookie route is
   `POST /api/dev/session`; both accept `{"owner":"pro"|"free"|"email"}`.

Queue thumbnails and the draft screen's image are fetched like the share flow:
the app downloads the owner-protected PNG with `expo-file-system` and the bearer
token into its cache, then renders the local file. React Native's core `Image`
does not reliably send custom headers in Expo Go, so do not switch these back to
`source={{ uri, headers }}`. A failed download shows a tappable retry
placeholder; a 401 returns the app to sign-in. With the phone on the demo owner,
the web log should show `200` for its `/api/media/draft-…png` requests. The seed
is unchanged: its `image_path` values already point at the rendered files.

The demo owner is an ordinary `auth_users` row, so ownership checks, version
conflicts and audit events behave exactly as they do for a real owner. Never set
`MOBILE_DEV_AUTH` on a shared or production server.

### Fake billing in development

Set `BILLING_PROVIDER=fake` and `MOBILE_DEV_AUTH=1` in `.env`, then use the
development-only `POST /api/dev/billing` route to walk a subscription without a
provider. It answers 404 unless both development flags are usable. `checkout`
starts a fake subscription, and the returned `externalId` is passed to `renew`,
`fail` and `cancel`:

```sh
curl -s http://localhost:3000/api/dev/billing -H 'Content-Type: application/json' \
  -d '{"action":"checkout","owner":"pro","plan":"business"}'
```

Every action goes through the same `applyBillingEvent` path the Stripe webhook
uses (#223), so duplicates, out-of-order deliveries and the owner's plan read the
same as production. `GET /api/entitlements` stays read-only. The fake adapter is
refused by a production build and no payment or network call is made.

### Stripe test mode

Checkout and the portal need `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PRO` (and
`STRIPE_PRICE_BUSINESS` when #222 settles a price) plus `NEXTAUTH_URL`. Checkout
also needs `STRIPE_WEBHOOK_SECRET`, because it refuses to sell when it could not
receive the event that grants the plan. Use Stripe test-mode keys and test cards
only; no live charge runs in development.

Webhooks need `STRIPE_WEBHOOK_SECRET` and a forwarder:

```sh
stripe listen --forward-to localhost:3000/api/billing/webhook
```

Copy the `whsec_…` secret it prints into `.env`. Checkout returns a Stripe URL;
the plan changes only when the webhook arrives and re-reads the subscription.
The account page shows a short "confirming" notice and reloads the plan, but the
success redirect itself grants nothing. Business has no price or button until
#222, and the App Store / Google Play purchases remain out of scope (#95). A
test-mode run with a test card has not been recorded yet: the webhook secret is
not configured for this repository.

**Stripe CLI as a stack (Dockhand and other single-file tools).** `docker-compose.stripe-listen.yml`
runs `stripe listen` as its own stack, next to `docker-compose.standalone.yml` and joined to the same
`edge` network. It connects out to Stripe and forwards test-mode events to
`http://praiseloop-web:3000/api/billing/webhook`, so Stripe never has to pass the WAF that guards a
development hostname. Variables, set in the tool's stack environment:

| Variable | Required | Meaning |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` | yes | Test-mode key (`sk_test_…` or restricted `rk_test_…`). The stack refuses to start without it |
| `EDGE_NETWORK` | no | Shared network name; must match the main stack (default `edge`) |
| `STRIPE_FORWARD_TO` | no | Target URL; the default is the `web` alias on `edge` |

Read the `whsec_…` the container logs on start ("Ready! Your webhook signing secret is …") and set it as
`STRIPE_WEBHOOK_SECRET` in the **main** stack, then redeploy that stack. The value is stable while the
`stripe_config` volume and the key stay the same. It is not the dashboard endpoint's secret: remove that
endpoint for the same host, or each event is delivered twice. This is for test mode only; real payments
need a dashboard webhook endpoint. The container shares `edge` with `web`, which trusts client-IP headers
from that network, so run only this container and cloudflared on it.

## Supervised draft-mode posting test (#207)

Direct Instagram/Facebook publishing (#234) is the only automatic route left after the 2026-11-27
removal. A supervised **live Facebook Page post succeeded on dev on 2026-12-24**
([results](integrations.md#first-live-facebook-post--2026-12-24)); Instagram has not been tested.
It works in Meta's Development mode for people with a role on the app. Customers need Business
Verification and App Review first (#263), so owners post approved drafts through the phone share
sheet meanwhile.

The local equivalent is the fake-client suite, which makes no external call:

```sh
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/effective_memory \
TEST_REDIS_URL=redis://localhost:6379 npm test
```

`tests/integration/meta-publish.test.ts` and `tests/integration/posting-worker.test.ts` seed synthetic owners, pages
and drafts, inject a fake Meta client and check the full state machine, the gate, retries,
idempotency and the public media link. `tests/browser/meta-connections.test.ts` walks
`/connections` in a production build with no Meta credentials and asserts that no request goes to
Meta.

### Repeating the live test on dev

1. Set `POSTING_MODE=live` on the stack and deploy **before** choosing the Page. Every dev deploy
   resets the demo business, its drafts, posting times and Page choice. The Facebook connection
   itself survived the deploys on 2026-12-24.
2. Check that `worker_started` logs `postingMode: "live"` and `metaConfigured: true`.
3. On `/connections`, connect if needed and choose the Page for the business.
4. On `/schedule`, set today's posting time a few minutes ahead, select the approved draft and
   confirm. This publishes for real, so get the owner's approval for the exact post first. Don't
   deploy or merge to `master` until it has settled.
5. Look for `posting_claim_settled` with `to: "sent"`, then check the Page itself.
6. Set `POSTING_MODE=off`, deploy again, and delete the test post from the Page.

### What a live test needs (owner tasks)

- `POSTING_MODE=draft` for **both** web and worker. They read the value independently, so changing
  only one leaves the other on its old mode. The old name `BUFFER_POSTING_MODE` is still read when
  `POSTING_MODE` is unset, so existing deployments keep their behaviour; set the new name on both
  services. `off` is the safe default.
- `META_APP_ID`, `META_APP_SECRET`, `META_REDIRECT_URI` (or an https `NEXTAUTH_URL`) and
  `CREDENTIAL_ENCRYPTION_KEY` on **both** web and worker (web connects the Page, the worker sends the
  post), plus the owner's Meta app and Page. Check that `worker_started` logs
  `metaConfigured: true` first; if it is false, posts fail with `not_configured` and nothing is sent. Meta must be able to
  fetch `https://<host>/api/public-media/<token>.jpg` from the internet; on the home dev stack the
  Cloudflare rule already allows this, so no change is needed
  ([current rule](#cloudflare-access-rule-for-devpraiseloopca)). A plain `http://localhost` setup fails with `media_url_unavailable`.
- `APP_ENV=dev` on web and worker for verbose logs (optional).
- The owner's effective plan must be **Pro or Business**. `automaticPosting` is false on Free and
  on an expired plan, so a queued post is refused before any provider call.
- The worker is running. Its posting tick is part of the normal worker loop
  (`DRAFT_PIPELINE_INTERVAL_MS`, default 60000).

### What each mode does

| Value | Worker | Scheduling | Result |
| --- | --- | --- | --- |
| `off` (default; any unknown value) | Makes no provider call and logs `posting_gate_off` | `POST /api/posting-slots/assign` answers 503 | Nothing is sent |
| `draft` | Runs the preflight only, creates no container, records the claim as `drafted` and returns the draft to `approved` | Confirm normally | Card: **Test mode: nothing was posted** |
| `live` | Publishes to the chosen Meta target and records the result | Confirm normally | A real post. Do not use it before owner approval |

The comparison is case-insensitive and trims spaces; anything other than `draft` or `live`,
including a typo, is treated as `off`. `POSTING_MODE` wins over `BUFFER_POSTING_MODE` when both are
set.

### What to look for in the logs (`APP_ENV=dev`)

Both containers write one JSON object per line. With `APP_ENV=dev` the level is `debug`, so every
API request, worker tick and posting decision is shown. Logs never contain tokens, captions,
review text or email addresses.

- **Web start:** `web_started` with `appEnv: "dev"`, `postingMode: "draft"`,
  `encryptionKeyConfigured: true` and `nextauthUrlIsHttps: true`. A false explains most failures.
- **Web requests:** each API request as `request_failed` on a server error; Meta connect failures
  log `meta_connect_failed` with a short `step` and error name.
- **Worker start:** `worker_started` with `appEnv: "dev"`, `postingMode: "draft"`,
  `metaConfigured: true` and `mediaBaseIsHttps: true`.
- **Worker ticks:** `posting_tick_start` with `mode: "draft"`, then `posting_submit_started` and
  `posting_claim_settled` with `to: "drafted"`, `draftStatus: "approved"` and `provider: "meta"`.
- **Gate off:** `posting_gate_off` every tick means the worker is not seeing `draft`; fix its
  environment and restart it.
- **Failure:** `posting_submit_failed` carries a short `kind` and error fields.

### If it fails, send this

Include the date and time with the business timezone, the business and draft ids, the mode on
**both** web and worker, and the scheduled time. Copy the relevant `posting_*`, `meta_connect_failed`
and `request_failed` lines from both containers (from a run with `APP_ENV=dev`), plus the exact
Approval-card and Schedule wording. Say what `/connections` shows for the target and whether
`worker_started` reported `mediaBaseIsHttps: true` and `metaConfigured: true`.

**Never send** Meta access or refresh tokens, `CREDENTIAL_ENCRYPTION_KEY`, session cookies or
`Authorization` headers, an OAuth `code` or `state`, captions, review text or email addresses.
Sanitized ids, times, states and short error codes are enough to diagnose the test.

## Quickstart — all containers (production-style)

```bash
cp .env.example .env
docker compose up --build
```

Runs migrations once, then starts the built web app (`next start`) and the
compiled worker. Generated images are shared between worker and web via the
`generated_media` volume. Put this behind a reverse proxy; only port 3000 is
published.

## Configuration

Copy `.env.example` to `.env`. Never commit `.env`.

| Variable | Required | Notes |
| --- | --- | --- |
| `DATABASE_URL` | yes (host exec) | Host execution connects to `...@localhost:5432/...`; Compose services build their own URL from `POSTGRES_*` via the `postgres` service name |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | yes (containers) | Defaults in `.env.example`; do not rename the database/volumes (data lives there) |
| `OPENAI_API_KEY` | no | Enables caption generation; without it the worker marks affected drafts `failed` with an actionable error instead of crashing |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | no | Caption generation through [OpenRouter](https://openrouter.ai) when `OPENAI_API_KEY` is unset (OpenAI wins if both are set). `OPENROUTER_MODEL` is required with the key and has no default: pick an id at openrouter.ai/models (ids ending in `:free` cost nothing but are rate limited, roughly 20 requests/minute and 50/day on a free account, and some providers log prompts, which contain reviewer quotes). The request asks the provider to turn reasoning off, because thinking models such as DeepSeek V4.1 Flash otherwise use the whole 400-token budget and return empty text. Weaker models fail the JSON/length checks more often; those drafts are marked `failed` and can be retried |
| `OPENAI_TIMEOUT_MS` | no | Caption provider timeout in milliseconds (default `20000`, applies to either provider); on timeout the draft is marked `failed` with an actionable error |
| `DRAFT_PIPELINE_INTERVAL_MS` | no | Worker sweep interval (default `60000`) |
| `APPLE_CLIENT_ID` | for phone Apple sign-in | Comma-separated audiences accepted from native Apple identity tokens. The app uses its bundle id `ca.visda.praiseloop`. It does not configure web sign-in. Empty fails closed with 401 (see [auth.md](auth.md)) |
| `APPLE_WEB_CLIENT_ID` | for web Apple sign-in | The Apple **Services ID**, used as NextAuth's Apple client id. The web button is hidden unless `APPLE_WEB_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY` are all set (see [auth.md](auth.md)) |
| `APPLE_TEAM_ID` | for web Apple sign-in | Apple Developer Team ID, the `iss` claim of the generated client-secret JWT |
| `APPLE_KEY_ID` | for web Apple sign-in | Key ID of the Sign in with Apple `.p8` key, the JWT header `kid` |
| `APPLE_PRIVATE_KEY` | for web Apple sign-in | PKCS#8 PEM contents of the `.p8` key; literal `\n` escapes are accepted for environment files. Never commit the value |
| `MICROSOFT_CLIENT_ID` | for Microsoft sign-in | Entra ID application (client) id, also the comma-separated audience list for phone ID tokens (the web sign-in uses the first id). The same id goes in the app's `EXPO_PUBLIC_MICROSOFT_CLIENT_ID`. Empty hides the web button and fails the phone exchange closed with 401 (see [auth.md](auth.md)) |
| `MICROSOFT_CLIENT_SECRET` | for web Microsoft sign-in | Client secret for the NextAuth `azure-ad` provider. The phone uses PKCE and never needs it. Never commit the value |
| `SIGNUP_MODE` | no (production: `invite`) | `open` (default) lets any completed provider sign-in create an owner; `invite` allows only a new owner whose address is in `INVITED_EMAILS`. An invalid value fails closed to `invite` with one warning. Existing owners, returning identities and linking a method to a signed-in owner are never blocked (see [auth.md](auth.md#invite-only-sign-up-for-the-pilot-195)) |
| `INVITED_EMAILS` | for `invite` mode | Comma and/or whitespace separated addresses, compared case-insensitively. Add or remove someone by editing `.env` and restarting the web service; no redeploy or migration. Never put real addresses in the committed examples |
| `EXPO_ACCESS_TOKEN` | no | Expo push access token; only needed if enhanced push security is enabled on the Expo project |
| `EMAIL_TRANSPORT` | no | `fake` (default outside production) or `resend`. `fake` records to an in-memory outbox and logs an `email_outbox` line, and is refused in a production process |
| `EMAIL_FROM` | for real sends | Sender, for example `Praise Loop <no-reply@mail.example.com>`, on a domain verified in Resend. With the fake transport it defaults to `Praise Loop <no-reply@praiseloop.invalid>` |
| `RESEND_API_KEY` | for real sends | Resend API key, supplied only through runtime secret configuration. A missing key (or `EMAIL_FROM`) fails closed with a clear `email_unavailable` error; nothing crashes at startup |
| `PASSWORD_BREACH_CHECK` | no | `on` or `off` for the Have I Been Pwned k-anonymity lookup (#286). Unset follows the process: on when `NODE_ENV=production`, off in development and tests. Only the first five hex characters of the password's SHA-1 leave the server; a timeout (2s) or error fails open and logs `password_breach_check_unavailable` without the password or hash. Tests always inject a fake fetcher |
| `GOOGLE_REVIEW_SYNC` | no | Set to `1` to enable Business Profile review sync (#46); unset or any other value leaves it off. Off hides the card on `/reviews` and makes every Google connect write answer `not_configured`. Also needs `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, a redirect base and `GOOGLE_TOKEN_KEY`. Connecting is refused for free plans. The worker needs its own copy of these Google variables (and `NEXTAUTH_URL`) to run the scheduled sync |
| `GOOGLE_BUSINESS_REDIRECT_URI` | no | Optional override; defaults to `${NEXTAUTH_URL}/api/google/callback`. Must match the redirect URI registered on the Google OAuth client exactly (`https://dev.praiseloop.ca/api/google/callback` on the dev tunnel) |
| `GOOGLE_TOKEN_KEY` | for Google sync | 32 random bytes, base64; encrypts refresh tokens for Business Profile connect/sync with owner/business-bound AAD. Changing it makes stored tokens undecryptable, so the owner must disconnect and reconnect. Never commit the value |
| `GOOGLE_SYNC_INTERVAL_HOURS` | no | Hours between review sync attempts for one connected location (default `6`, clamped to `1`–`168`; non-numeric values use the default). An attempt is recorded even when the provider fails, so failures back off instead of retrying every worker tick |
| `GOOGLE_SYNC_BATCH` | no | Maximum connections synced per worker tick (default `3`; positive integers only), handled sequentially. Both variables are read by the worker, which needs `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REVIEW_SYNC`, `GOOGLE_TOKEN_KEY` and `NEXTAUTH_URL` in its own environment |
| `GOOGLE_PERFORMANCE_SYNC` | no | Set to `1` to show Google's own daily numbers on the Results card and fetch them in the worker (#323). Off unless `GOOGLE_REVIEW_SYNC` is also on, because the Performance API may need enabling in our Cloud project first. Both web and worker read it; with it off the card has no "On Google" row and the worker makes no metrics call |
| `GOOGLE_METRICS_INTERVAL_HOURS` | no | Hours between performance fetches for one connected location (default `24`, clamped to `6`–`168`; non-numeric values use the default). A failed attempt still records a timestamp, so failures back off instead of retrying every tick; this clock is separate from `GOOGLE_SYNC_INTERVAL_HOURS` |
| `GOOGLE_METRICS_BATCH` | no | Maximum connections fetched per worker tick (default `3`; positive integers only), handled sequentially. The worker needs the Google OAuth variables and `NEXTAUTH_URL` in its own environment as for review sync |
| `APIFY_TOKEN` | no | Enables the removable Apify Google-reviews stopgap (#232, see [integrations.md](integrations.md)). Read from the environment and sent only as a Bearer header; a missing token hides the feature and makes its start route answer 503. Never commit a real token |
| `APIFY_REVIEW_LIMIT_FREE` / `APIFY_REVIEW_LIMIT_PRO` / `APIFY_REVIEW_LIMIT_BUSINESS` | no | Reviews requested per Apify run for that plan (defaults `5` / `10` / `15`). The plan is read as a plain string; an unknown plan uses the free limit. Missing or invalid values use the defaults |
| `APIFY_REVIEW_RUN_INTERVAL_HOURS` | no | One Apify run per business per interval on every plan (default `24`). A failed or timed-out run can be retried |
| `APIFY_MAX_CHARGE_USD` | no | Apify's `maxTotalChargeUsd` for every run (default `0.50`). This is a spend cap on the owner's own Apify account |
| `MEDIA_ROOT` | no | Where rendered draft images are written/served (default `private-media`, the owner-protected `generated_media` volume mount in Compose; host upgrades must move existing images there as described in [auth.md](auth.md)) |
| `POSTING_MODE` | no | `off` (default), `draft` or `live`; anything else is treated as `off`. `draft` runs the Meta preflight only and publishes nothing, `live` publishes. Web and worker read it separately, so set both. See [the supervised draft-mode test](#supervised-draft-mode-posting-test-207) |
| `BUFFER_POSTING_MODE` | no | Legacy fallback for the gate, read **only** when `POSTING_MODE` is unset, so existing deployments keep their behaviour. Do not use it in new deployments |
| `CREDENTIAL_ENCRYPTION_KEY` | for provider tokens | 32 random bytes, base64. Encrypts Meta Page tokens at rest. Changing it makes stored tokens undecryptable, so owners must reconnect |
| `META_APP_ID` / `META_APP_SECRET` | for Meta connect | Business-type Meta app credentials (#234, [integrations.md](integrations.md)). Missing either, the encryption key or a redirect base makes `POST /api/meta/connect` answer 503. Never commit the secret |
| `META_REDIRECT_URI` | no | Optional override; defaults to `${NEXTAUTH_URL}/api/meta/callback`. Must match the Facebook app's redirect URI exactly |
| `META_CONFIG_ID` | no | Optional Facebook Login for Business configuration id; when set it replaces the scope list with the permissions configured in the app dashboard |
| `META_GRAPH_VERSION` | no | Graph API version used by connect (default `v27.0`); an invalid value fails closed |
| `STRIPE_SECRET_KEY` | for checkout | Stripe secret key (#223). Missing it hides checkout and the portal (503) and no plan can be bought. Development uses a test-mode key |
| `STRIPE_WEBHOOK_SECRET` | for webhooks | Signing secret from the Stripe dashboard or `stripe listen`. Missing it makes `/api/billing/webhook` answer 503, so no event is trusted |
| `STRIPE_PRICE_PRO` / `STRIPE_PRICE_BUSINESS` | per paid plan | Recurring monthly price ids. A plan without a price cannot be checked out; Business stays unset until #222 |
| `BILLING_PROVIDER` | no | `fake` enables the local billing adapter and the development-only `POST /api/dev/billing` walkthrough (#219). Refused in a production process, like `MOBILE_DEV_AUTH`; Stripe is selected instead when its keys are set |
| `APP_ENV` | no | `prod` (default) or `dev`; `dev` logs every API request, worker tick and posting decision. See [Logging](#logging) |
| `LOG_LEVEL` | no | `debug`, `info`, `warn` or `error`; overrides the level chosen by `APP_ENV` |
| `REDIS_URL` | no | Reserved for future queue work; unused by the current worker |

Postgres and Redis ports are bound to loopback (`127.0.0.1`) only — reachable
from the host, not exposed to the network.

Meta connect and the live publishing client (#234) are built and were used for one live Facebook
Page post on dev on 2026-12-24; Instagram is untested (#263). With the Meta app credentials,
`CREDENTIAL_ENCRYPTION_KEY` and a redirect base set, `POST /api/meta/connect` returns a Facebook
Login URL and the callback stores encrypted Page tokens; without them the route answers 503.
Tests use a fake Graph client and never reach Meta. See
[integrations.md](integrations.md#direct-instagram-and-facebook-publishing-234--checked-2026-11-05)
for the owner setup, permissions and App Review steps.

### Email in development

Outside production `EMAIL_TRANSPORT` defaults to `fake`, so nothing is sent and no
key is needed. Each message is kept in the process's in-memory outbox and logged
once as `email_outbox {json}` with its recipient, subject and body; read a sign-in
code from that line (`docker compose logs -f web`, or the terminal running
`npm run dev`), or open `http://localhost:3000/dev/outbox`. That page exists only in a
development process using the fake transport. Tests also use the fake transport or a
mocked `fetch`, so they never reach the network; select `resend` explicitly outside
production only when trying a real send.

During email sign-in, request a code from the landing page or the phone sign-in screen
and read it at `/dev/outbox` or from the log line. The code expires after ten minutes
and can be used once; a newer request replaces it. The seeder's `dev-owner-email`
(`demo-email@praiseloop.invalid`) is an email-only owner, so signing in with that
address walks the returning-owner path and the empty account it lands on.

For a real send, complete the owner steps in [integrations.md](integrations.md) and
set `EMAIL_TRANSPORT=resend`, `EMAIL_FROM` (on the verified domain) and
`RESEND_API_KEY` in `.env`, then restart web. The key is a secret: keep it out of the
repository, logs and screenshots. Without the key or sender, email features fail
closed with `email_unavailable`; the app still starts and serves other routes.

## Database migrations

- `npm run db:migrate` — applies SQL files from `db/migrations` in filename order; applied files are recorded in `schema_migrations`
- A migration is identified by the name after its number. Renumbering a file that was already applied (for example when rebasing past another PR) records the new filename and skips the SQL instead of running it twice, so never reuse that name for different SQL.
- `npm run db:health` — connectivity check

## Tests, lint, typecheck, build

```bash
npm run test:unit         # pure logic; needs nothing running
npm run test:integration  # needs TEST_DATABASE_URL and TEST_REDIS_URL
npm test                  # both of the above
npm run test:browser      # needs TEST_DATABASE_URL, npm run build and Chromium (CHROMIUM_PATH)
npm run test:e2e          # same, plus TEST_REDIS_URL and openssl
npm run lint      # ESLint
npm run typecheck # tsc --noEmit
npm run build     # next build
```

Add a name to run matching suites only: `npm run test:integration -- posting-worker`. The commands
stop with an error when a service they need is not configured, instead of skipping. All data is
synthetic and no outside service is called. [AGENTS.md](../AGENTS.md) says which folder a test
belongs in. CI runs each type as its own job (`.github/workflows/ci.yml`).

The e2e test (`tests/e2e/full-journey.test.ts`, #345) starts the built web app and the real worker and
walks from sign-up to a published Facebook post. Each process gets only the environment that
`docker-compose.yml` passes to it, so a setting missing from one of them fails the test. A preload
(`tests/support/route-outside-calls.cjs`) sends every `fetch` to another host to local stand-ins for
Resend, OpenAI and Meta; any other call fails the test. To follow a new outside service, add it to
`tests/support/outside-services.ts`.

### Opt-in live-provider verification

`npm test` never calls the paid provider. To verify caption decoding against
the real OpenAI Responses API (one paid call):

```bash
LIVE_PROVIDER_VERIFY=1 OPENAI_API_KEY=sk-... npm run test:live
```

Without `LIVE_PROVIDER_VERIFY=1` and `OPENAI_API_KEY` the script reports the
skip honestly and exits 0, so CI stays green without credentials.

## Worker

- `npm run worker` — draft generation loop (quote selection → captions → image render) every `DRAFT_PIPELINE_INTERVAL_MS`
- `npm run worker:schedule` — retired; fails closed pending verified provider setup

## Production deployment notes

- `docker compose up --build` is the production-style path: multi-stage builds, deterministic `npm ci`, healthchecks, bounded shutdown (`stop_grace_period`), shared media volume, loopback-only database/Redis ports.
- Prefer the published images for a server: every merge to master and every `v*` tag builds `ghcr.io/praiseloop/praise-loop-web` and `ghcr.io/praiseloop/praise-loop-worker` after CI passes. See [Published images](#published-images).
- Restart safety: database and generated media live in named volumes (`postgres_data`, `generated_media`); container restarts preserve them.
- Image delivery: the worker writes PNGs into the shared `generated_media` volume; the web container serves them via `GET /api/media/<filename>` (see `app/api/media/[name]/route.ts`). Browsers should always use the `/api/media/...` URL stored in `draft_posts.image_path` — never a bare `public/generated/...` path, because runtime-written files under `public/` are not guaranteed to be served by the Next production server.

## Pilot hosting

Runs the production stack on the home server, reachable over HTTPS through a
Cloudflare Tunnel with no inbound ports ([hosting plan](mobile-plan.md#hosting)).
`docker-compose.pilot.yml` adds `cloudflared` and unpublishes the web port, so
only the tunnel (an outbound connection) reaches `web`. Postgres and Redis stay
on loopback. Commands marked **owner** touch the real server and secrets, so the
owner runs them.

1. **Owner:** in Cloudflare Zero Trust, create a tunnel, add a public hostname
   (for example `praise.example.com`) with service `http://web:3000`, and copy
   the tunnel token.
2. **Owner:** on the server, `cp .env.example .env` and set strong
   `POSTGRES_PASSWORD`, `NEXTAUTH_SECRET`, Google and OpenAI keys,
   `CLOUDFLARE_TUNNEL_TOKEN`, `SIGNUP_MODE=invite` with the pilot's addresses in
   `INVITED_EMAILS`, and `NEXTAUTH_URL=https://praise.example.com`. The
   app's production `API_BASE_URL` is that same URL. Add
   `https://praise.example.com/api/auth/callback/google` as an authorized
   redirect URI on the Google OAuth client ([auth.md](auth.md)).
3. **Owner:** start it: `docker compose -f docker-compose.yml -f docker-compose.pilot.yml up -d --build`.
4. Verify from outside the home network (phone on mobile data):
   `curl -I https://praise.example.com/` works, and
   `nc -vz <home public IP> 3000 5432 6379` is refused.

### Cloudflare access rule for dev.praiseloop.ca

Checked in the Cloudflare dashboard on 2026-12-24. The `praiseloop.ca` zone has one custom rule
(**Security > Security rules**), action **Block**, status **Active**, named
`dev.praiseloop.ca: home IP only, except /api/mobile/ and /api/public-media/`:

```text
(http.host eq "dev.praiseloop.ca" and not ip.src eq <home IP> and not
starts_with(http.request.uri.path, "/api/mobile/") and not
starts_with(http.request.uri.path, "/api/public-media/"))
```

| Path on `dev.praiseloop.ca` | From the home IP | From anywhere else |
| --- | --- | --- |
| `/api/mobile/*` (the phone's bearer-token API) | allowed | allowed |
| `/api/public-media/*` (images Meta fetches when posting) | allowed | allowed |
| everything else | allowed | blocked |

Both exceptions are in place, so a Meta posting test needs **no Cloudflare change**. Edit the rule
only when the home IP changes (the web side is locked out until then) or another path must be
public, and update this section at the same time. The real IP is only in Cloudflare; keep it out
of the repo.

### One-file stack for Dockhand, Portainer and similar

Tools that take a single compose file can't merge `docker-compose.yml` with the pilot
overlay, and have no repo checkout to build from. `docker-compose.standalone.yml` is the
same stack in one file: published `ghcr.io` images only and no host ports (Postgres and
Redis are reachable inside the stack only, so they can't clash with other stacks on the
server). **It does not include the Cloudflare Tunnel.** The tunnel is infrastructure, so it
runs as its own stack and reaches the app over a shared Docker network.

- **One-time network:** create it on the server with `docker network create edge` (or set
  `EDGE_NETWORK` to another name). `web` joins it under the alias `praiseloop-web`.
  Attach only cloudflared to it: `web` trusts the client-IP headers that arrive over it.
- **The tunnel stack** (its own stack in the tool, with its own token) looks like this, and
  the tunnel's public hostname then points at `http://praiseloop-web:3000`:

  ```yaml
  services:
    cloudflared-praiseloop:
      image: cloudflare/cloudflared:2025.9.1
      command: tunnel --no-autoupdate run
      environment:
        - TUNNEL_TOKEN=${PRAISELOOP_TUNNEL_TOKEN}
      networks: [edge]
      restart: unless-stopped
      logging:
        driver: json-file
        options:
          max-size: "10m"
          max-file: "3"
  networks:
    edge:
      name: edge
      external: true
  ```
- Point the tool at `docker-compose.standalone.yml` (in Dockhand: deploy from Git, branch
  `master`) and set the variables in the tool's stack environment, not in the file.
  Required: `POSTGRES_PASSWORD`, `NEXTAUTH_SECRET` and `NEXTAUTH_URL`; the stack won't start
  without them. The rest match `.env.example`. If the images are private, add `ghcr.io`
  registry credentials to the tool first.
- Pin `PRAISELOOP_TAG` to a release tag, or leave it at `latest` to follow master.
- **Automatic dev deploys:** CI's `deploy-dev` job calls the dev stack's Dockhand webhook after
  every push to `master`, once the `images` job has published the new `latest`. Do not add the
  Dockhand URL as a GitHub repository webhook instead: GitHub fires that on push, before the
  images exist, so Dockhand would redeploy the previous build. Dockhand only answers once the
  redeploy is done (image pull and restart, often more than a minute), so the job waits up to 10
  minutes for the reply. The job signs a GitHub-style push
  payload (`X-Hub-Signature-256`, HMAC-SHA256) with the repository secrets
  `DOCKHAND_WEBHOOK_URL` and `DOCKHAND_WEBHOOK_SECRET`; the secret must match the one set on the
  stack's webhook in Dockhand. Without those secrets the job skips with a notice. A non-2xx
  response fails the job. Rotate the secret in both places together.

#### Resetting the demo accounts on every dev deploy (#300)

The stack's one-shot `seed` service runs after `migrate` on every deploy. On the dev stack it
resets the demo owners to the synthetic seed data (the same businesses, reviews and drafts as
`npm run dev:seed`, from `scripts/seed/fixtures.ts` and `sample-data/csv/`). Anything done to
those accounts since the last deploy is lost; other owners are never touched. Each reset also
deletes any Google Business Profile connection the demo owners made, so a live Google test must
be reconnected after any deploy (including one triggered by merging to `master`). Set these in
the **dev** stack's environment only:

| Variable | Value |
| --- | --- |
| `DEMO_SEED` | `1` |
| `APP_ENV` | `dev` (already set for verbose logs on the dev stack) |
| `DEMO_SEED_HOSTS` | `dev.praiseloop.ca`: must equal the host in `NEXTAUTH_URL` |
| `DEMO_SEED_PASSWORD` | 12+ characters, not the repo's documented demo password. Keep it in the stack environment only |

Then sign in on the dev site with **Sign in with a password**, using that password and one of:

| Email | Plan | Businesses |
| --- | --- | --- |
| `demo@praiseloop.invalid` | Pro | Copper Kettle Café |
| `demo-business@praiseloop.invalid` | Business (web subscription) | Copper Kettle Café Riverside, Hespeler Powder Coating |
| `demo-free@praiseloop.invalid` | Free | Harbour Bike Repair |
| `demo-email@praiseloop.invalid`, `demo-password@praiseloop.invalid` | Free | None |

Safety: without `DEMO_SEED=1` the service logs `demo_seed_skipped` and exits 0, so production
runs the same file harmlessly. With it, the service refuses (logs `demo_seed_refused`, exits 1,
writes nothing) unless `APP_ENV=dev`, the `NEXTAUTH_URL` host is in `DEMO_SEED_HOSTS` and is
not `praiseloop.ca`, `www.praiseloop.ca` or `app.praiseloop.ca`, the database is the stack's
own `postgres`, and the password passes the rules. `web` and `worker` don't wait for it, so a
refused seed never blocks a deploy. The demo addresses are `.invalid`, so the weekly email is
turned off for them and the Resend transport drops any mail to `@praiseloop.invalid`. The
one-click demo buttons stay off on the dev site (they need a non-production build).
- Keep it in step with `docker-compose.yml`. `tests/unit/tooling.test.ts` fails when a
  variable it passes to a service is missing from the standalone file.
- `ops/backup.sh` and `ops/restore.sh` use `docker compose ... exec`, which needs the
  file and the stack's project name: set `COMPOSE="docker compose -p <stack name> -f docker-compose.standalone.yml"`
  (with the variables exported) when running them from a checkout on the server.

### Logging

Both containers (web and worker) write one JSON object per line to stdout/stderr (`docker logs`,
or the logs view in Dockhand). There are two modes, chosen with `APP_ENV`:

| | `APP_ENV=prod` (the default) | `APP_ENV=dev` |
| --- | --- | --- |
| Level | `info` | `debug` |
| Shown | startup line, warnings, errors, ticks that did something | everything in prod, plus **every API request** (method, path without the query, status, milliseconds, why it was refused), every worker tick, every posting decision, each failed step with its cause, and error messages |

`LOG_LEVEL` (`debug`, `info`, `warn`, `error`) overrides the mode. Set `APP_ENV=dev` in the Dockhand
stack for the dev site and leave it unset (or `prod`) for production.

What is logged in **both** modes, and so is safe to keep: ids, states, HTTP statuses, short error
names and codes, counts, durations, and whether a setting is present. **Never** logged: tokens, client
secrets, OAuth `code`/`state`/verifier, cookies or Authorization headers, request bodies or query strings,
captions, quotes, review text, email addresses. `lib/log.ts` enforces this by field name and replaces any
long token-like string, so a careless call site still cannot leak; `tests/unit/log.test.ts` proves it.

Where to look:

- On start, `web_started` and `worker_started` list how the process was configured (presence only), so
  a missing `META_APP_SECRET`, an `http://` `NEXTAUTH_URL` or `postingMode: "off"` is visible at once.
- A server error in any API route is always logged as `request_failed` (it used to be swallowed).
- Connecting Meta: a failed step logs `meta_connect_failed` with a short `step`, the HTTP status
  and Meta's short error name; it never logs a token, code or state.
- Posting: `posting_submit_started`, `posting_claim_settled`, and `posting_gate_off` when
  `POSTING_MODE` stops everything.

### Log rotation

Docker keeps each container's output in a log file that grows without limit by default.
Every service in `docker-compose.yml`, `docker-compose.standalone.yml`, the pilot
overlay's `cloudflared` and the sample tunnel stack in the one-file section above uses
the `json-file` driver with `max-size: 10m` and
`max-file: 3`: at most about 30 MB of logs per service, with the oldest lines deleted
automatically, so logs hold the most recent activity (usually a few days) and cannot
fill the disk. The public privacy policy says logs are rotated automatically, so keep
this in every stack that runs production, and update the policy if the limits change.
Cloudflare and GitHub keep their own logs under their own policies.

### Backups and restore

`ops/backup.sh` writes a gzipped `pg_dump` and a tarball of the `generated_media`
volume, checks both, copies them off the machine with [rclone](https://rclone.org)
(`BACKUP_REMOTE`, for example Backblaze B2 or Google Drive), and deletes copies
older than `RETENTION_DAYS` (default 14). **Owner:** configure an rclone remote,
then cron it from the repo root:

```cron
30 3 * * * cd /srv/praise-loop && BACKUP_REMOTE=offsite:praise-loop HEALTHCHECK_PING_URL=<backup heartbeat URL> ops/backup.sh >> /var/log/praise-backup.log 2>&1
```

Restore (replaces the database and media) into a fresh or running stack:

```bash
rclone copy offsite:praise-loop/db-<stamp>.sql.gz . && rclone copy offsite:praise-loop/media-<stamp>.tar.gz .
COMPOSE="docker compose -f docker-compose.yml -f docker-compose.pilot.yml" ops/restore.sh db-<stamp>.sql.gz media-<stamp>.tar.gz
```

Drill the restore after setup and after any change to the stack. The script was
drilled on a throwaway local stack: seed a business and a media file, back up,
`docker compose down -v`, restore into a new project, and both came back.

### Uptime alert

`ops/healthcheck.sh` requests `PUBLIC_URL/api/auth/providers` and pings
`HEALTHCHECK_PING_URL` only on success. Create two heartbeat checks in a free
Healthchecks.io account (one for this, one for the backup) that email or push
the owner when a ping is missing. Cron it every 5 minutes:
`*/5 * * * * PUBLIC_URL=https://praise.example.com HEALTHCHECK_PING_URL=... /srv/praise-loop/ops/healthcheck.sh`.
A power or internet outage stops the pings, which raises the alert.

### Published images

The `images` job in `.github/workflows/ci.yml` builds both images on every PR with
`push: false`, so a broken Dockerfile fails review. On master it pushes after
`verify` passes; version tags also get semver tags. Images are `linux/amd64` only
(see [decisions](decisions.md)).

```bash
# First run on a server with the repo checked out (pulls instead of building):
docker compose pull
docker compose up -d

# Pin the exact build that CI produced (short sha tag):
PRAISELOOP_TAG=sha-abc1234 docker compose pull
PRAISELOOP_TAG=sha-abc1234 docker compose up -d

# Roll back: pick an earlier sha- tag and repeat. Migrations are forward-only,
# so restore the matching database backup if the release included a migration.
PRAISELOOP_TAG=sha-def5678 docker compose up -d
```

`docker-compose.yml` keeps `build:` so local and dev builds still work; Compose
uses the `image:` when it is present. `migrate`, `web` and `worker` use the
published web/worker images (migrate runs the worker image).

GHCR packages are private by default. Log the server in once if pulls return
`denied`; use a token with `read:packages` (a classic PAT is simplest):

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin
```

Making the packages public avoids that step, but only do it if images can never
contain secrets — configuration is supplied from the environment at runtime.
