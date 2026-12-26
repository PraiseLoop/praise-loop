# AGENTS.md

Rules for any coding agent in this repo. `CLAUDE.md` has the commands and architecture,
`docs/design.md` is the map of the app, and `CONTRIBUTING.md` has the PR rules.

## Work test first

Prefer test-driven development for every behaviour change:

1. **Red.** Write the smallest test that describes the behaviour. Run it and check that it fails
   for the reason you expect. A test that has never failed proves nothing.
2. **Green.** Write the least code that makes it pass.
3. **Refactor.** Tidy up with the tests still passing.

- **Bugs:** reproduce the bug in a failing test before fixing it. Put it at the lowest level that
  can show the bug.
- **Refactors:** make sure the behaviour is covered first, then change no assertions.
- Never weaken, skip or delete a test to get a green run. If a test is wrong, say why in the PR.
- Docs, copy and config with no behaviour don't need a test. If you skip the test-first order for
  something else, say so in the PR.

## Where tests go

Each type has its own folder, command and CI job. Use the first one that can prove the behaviour.

| Folder | What belongs there | Needs | Command |
| --- | --- | --- | --- |
| `tests/unit` | Pure logic and rendering. No database, no network | Nothing | `npm run test:unit` |
| `tests/integration` | Services, route handlers and SQL against a real database | Postgres, Redis | `npm run test:integration` |
| `tests/browser` | One screen or HTTP surface in the production build, with seeded data | Postgres, Chromium, `npm run build` | `npm run test:browser` |
| `tests/e2e` | A whole customer journey with the real web app and worker running together. Keep these few | Postgres, Redis, Chromium, `openssl`, `npm run build` | `npm run test:e2e` |
| `tests/live` | Opt-in calls to a paid provider. Never in CI | Real key, owner's say-so | `npm run test:live` |
| `mobile/__tests__` | The phone app (Jest) | `cd mobile` | `npm test` |

- Name suites `<topic>.test.ts`. The runner (`tests/run.ts`) finds them, so there is no list to
  update. Helpers go in `tests/support`.
- Run one suite by name: `npm run test:integration -- password-auth`.
- Suites are plain `assert` scripts, each run in its own process. Use synthetic data only and fake
  every outside service.
- Before asking for review: `npm run lint && npm run typecheck && npm test`, plus
  `npm run test:browser` when a screen changed and `npm run test:e2e` when web, worker or compose
  settings changed.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
