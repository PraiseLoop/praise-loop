# PraiseLoop

Turns existing customer reviews into ready-to-post social media content for local
businesses: deterministic quote selection, AI captions in the brand voice, branded
image rendering, and a human-in-the-loop approval queue.

Owners use the web app, including on their phones. A native phone app lives in
`mobile/` and is parked until the web pilot shows owners use and pay for PraiseLoop
([roadmap](docs/roadmap.md)).

## Prerequisites

- Node.js 22+ and npm 10+ (see `.nvmrc`)
- Docker with the Compose plugin (runs Postgres and Redis containers); the
  all-containers dev override needs Compose 2.24.4+ (`docker compose version`)

## Quickstart — host + containers (recommended for development)

```bash
cp .env.example .env
npm ci
docker compose up -d postgres redis
npm run db:migrate
npm run db:health
npm run dev        # web on http://localhost:3000
npm run worker     # in another terminal: draft generation loop
```

Before customer access, configure owner sign-in and claim any legacy data as
described in [docs/auth.md](docs/auth.md).

All-containers workflows, configuration, tests and deployment:
[docs/development.md](docs/development.md).

## Where things live

| Folder | What's in it |
|---|---|
| `app/` | Web pages and API routes (Next.js) |
| `lib/` | Shared code: `services/` (business logic), `integrations/` (outside APIs), `posting/` (posting wording and helpers); sign-in and the rest are at the top level |
| `worker/` | The background process: drafts, posting, emails, Google sync, cleanup |
| `db/migrations/` | Database changes, applied in filename order |
| `tests/` | Tests by type; [AGENTS.md](AGENTS.md) says which goes where |
| `mobile/` | The phone app, its own package |
| `scripts/` | Operator and developer commands, and the demo data seeder |
| `ops/` | Backup, restore and health-check scripts |
| `sample-data/` | Synthetic reviews for development and tests |

## Current status

- Owners share approved posts themselves, from the phone's share sheet or by saving the
  image. Nothing posts without approval.
- Automatic posting to Facebook works on dev but isn't offered yet: it needs Meta Business
  Verification and App Review (#263). Instagram hasn't been tested live. `POSTING_MODE` is
  off by default.
- Reviews come from a CSV file, a Google Takeout export or the optional Apify fetch.
  Google Business Profile sync is built, off by default, and enabled with
  `GOOGLE_REVIEW_SYNC` ([integrations](docs/integrations.md)).
- Production hosting is not set up yet (#90). [docs/roadmap.md](docs/roadmap.md) has what's next.

## Documentation

| Doc | What's in it |
|---|---|
| [docs/design.md](docs/design.md) | **Start here.** How the whole app works and why: system map, domain, auth, status, rules, how to change things |
| [docs/roadmap.md](docs/roadmap.md) | What is built, what is next and what is waiting on the owner |
| [docs/mobile-plan.md](docs/mobile-plan.md) | The parked phone app plan, and what moved to the web |
| [docs/product.md](docs/product.md) | Who it's for and what the MVP does |
| [docs/architecture.md](docs/architecture.md) | Stack, modules, data flow and rules |
| [docs/decisions.md](docs/decisions.md) | Decision log |
| [docs/features.md](docs/features.md) | How each shipped feature works, and how to test and roll it back |
| [docs/auth.md](docs/auth.md) | Owner sign-in, access rules and media privacy |
| [docs/integrations.md](docs/integrations.md) | Direct Meta publishing and Google Business Profile: how they work and owner setup |
| [docs/development.md](docs/development.md) | Containers, configuration, migrations, tests, worker, deployment |
| [docs/meta-app-review.md](docs/meta-app-review.md) | Draft Meta App Review submission |
| [docs/billing.md](docs/billing.md) | Plans, Stripe and entitlements |
| [docs/pilot.md](docs/pilot.md) | Running the paid pilot |
| [AGENTS.md](AGENTS.md) | Rules for coding agents: test first, and where tests go |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Team rules and the agent workflow |
