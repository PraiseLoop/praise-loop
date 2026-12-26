import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Runs every suite of one type, each in its own process, and reports them all.
 *
 *   npm run test:integration                   every suite in tests/integration
 *   npm run test:integration -- password       only suites whose name contains "password"
 *   npm run test:integration -- --shard=1/3    one third of them (used by CI)
 *
 * Suites skip themselves when a service is missing, which looks like a pass. So this
 * refuses to start unless everything the type needs is there.
 */
const NEEDS: Record<string, { env: string[]; build?: boolean; set?: Record<string, string> }> = {
  unit: { env: [] },
  integration: { env: ["TEST_DATABASE_URL", "TEST_REDIS_URL"] },
  browser: { env: ["TEST_DATABASE_URL"], build: true, set: { TEST_BROWSER: "1", TEST_AUTH_HTTP: "1" } },
  e2e: { env: ["TEST_DATABASE_URL", "TEST_REDIS_URL"], build: true }
};

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const [type = "", ...args] = process.argv.slice(2);
const needs = NEEDS[type];
if (!needs) fail(`Usage: tests/run.ts <${Object.keys(NEEDS).join("|")}> [name] [--shard=n/total]`);

const missing = needs.env.filter(name => !process.env[name]);
if (missing.length) fail(`The ${type} tests need ${missing.join(" and ")}. See docs/development.md.`);
if (needs.build && !existsSync(".next/BUILD_ID")) fail(`The ${type} tests need a production build: run npm run build first.`);

const folder = join("tests", type);
const files = readdirSync(folder).sort();
// A misnamed file would never run, so treat it as an error.
const misnamed = files.filter(name => !name.endsWith(".test.ts"));
if (misnamed.length) fail(`${folder} may only hold *.test.ts files (helpers go in tests/support): ${misnamed.join(", ")}`);

const shardArg = args.find(arg => arg.startsWith("--shard="));
const shard = shardArg?.match(/^--shard=(\d+)\/(\d+)$/);
if (shardArg && (!shard || +shard[1] < 1 || +shard[1] > +shard[2])) fail(`Bad shard: ${shardArg}`);
const filter = args.find(arg => !arg.startsWith("--"));
const suites = files
  .filter(name => !filter || name.includes(filter))
  .filter((_, index) => !shard || index % +shard[2] === +shard[1] - 1);
if (!suites.length) fail(`No ${type} suite matches.`);

const failed: string[] = [];
for (const name of suites) {
  console.log(`\n=== ${type}/${name}`);
  const started = Date.now();
  const result = spawnSync(process.execPath, ["-r", "ts-node/register", join(folder, name)], {
    stdio: "inherit",
    env: { ...process.env, ...needs.set }
  });
  const passed = result.status === 0;
  if (!passed) failed.push(name);
  console.log(`=== ${passed ? "passed" : "FAILED"} ${type}/${name} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
}
console.log(`\n${suites.length - failed.length} of ${suites.length} ${type} suites passed.`);
if (failed.length) fail(`Failed: ${failed.join(", ")}`);
