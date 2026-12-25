import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { databaseFixture } from "../support/db-fixture";
import { assertDeploySeedable, assertSeedable } from "../../scripts/seed/guard";
import { SEED_BUSINESSES } from "../../scripts/seed/fixtures";
import { runSeed } from "../../scripts/seed/seed";
import { entitlementsFor } from "../../lib/services/entitlements";
import { QUOTE_TEMPLATES } from "../../lib/branding";
import { resultsFor } from "../../lib/services/results";

const DEV = { MOBILE_DEV_AUTH: "1", NODE_ENV: "development" };
// A dev-stack deploy (#300): production build, explicit flag and an allow-listed host.
const DEPLOY_PASSWORD = "synthetic-deploy-password-300";
const DEPLOY = {
  NODE_ENV: "production",
  DEMO_SEED: "1",
  APP_ENV: "dev",
  NEXTAUTH_URL: "https://dev.example.invalid",
  DEMO_SEED_HOSTS: "dev.example.invalid",
  DEMO_SEED_PASSWORD: DEPLOY_PASSWORD,
  DATABASE_URL: "postgresql://u:p@postgres:5432/d"
};

// Everything a person can see, without row ids (a re-seed rebuilds rows, so ids move).
async function snapshot(client: PoolClient, media: string) {
  const rows = async (sql: string) => (await client.query(sql)).rows;
  return {
    owners: await rows("SELECT id,email,name,weekly_email_enabled,posting_reminder_enabled FROM auth_users ORDER BY id"),
    methods: await rows("SELECT owner_id,provider,provider_account_id,email FROM auth_accounts ORDER BY owner_id,provider"),
    passwords: await rows("SELECT owner_id,email,scrypt_n,scrypt_r,scrypt_p,key_length,verified_at IS NOT NULL verified FROM password_credentials ORDER BY owner_id"),
    plans: await rows("SELECT owner_id,plan,source FROM owner_plans ORDER BY owner_id"),
    subscriptions: await rows("SELECT owner_id,provider,external_id,plan,status FROM owner_subscriptions ORDER BY owner_id"),
    planEvents: await rows("SELECT owner_id,plan,actor FROM owner_plan_events ORDER BY owner_id,id"),
    tokens: await rows("SELECT owner_id,token,platform FROM device_push_tokens ORDER BY token"),
    businesses: await rows("SELECT name,owner_id,timezone,brand_tone,brand_colors,weekly_target,brand_voice FROM businesses ORDER BY name"),
    reviews: await rows(`SELECT b.name,r.source_review_id,r.rating,r.author_name,r.text,r.reviewed_at,r.duplicate_of IS NULL canonical
      FROM reviews r JOIN businesses b ON b.id=r.business_id ORDER BY b.name,r.source_review_id`),
    drafts: await rows(`SELECT b.name,r.source_review_id,d.status,d.quote_text,d.caption_text,d.audit_note,d.image_path IS NOT NULL has_image,
      d.shared_at IS NOT NULL has_shared_at,d.version,
      (SELECT string_agg(e.from_status||'>'||e.to_status||':'||e.reason,',' ORDER BY e.id) FROM draft_events e WHERE e.draft_id=d.id) history,
      (SELECT state||':'||attempts FROM generation_jobs j WHERE j.draft_id=d.id) job
      FROM draft_posts d JOIN businesses b ON b.id=d.business_id JOIN reviews r ON r.id=d.review_id ORDER BY b.name,r.source_review_id`),
    periods: await rows("SELECT b.name,p.target,p.allocated,p.completed,p.reason FROM generation_periods p JOIN businesses b ON b.id=p.business_id ORDER BY b.name"),
    google: await rows("SELECT b.name,g.location_name,g.status,g.encrypted_refresh_token IS NULL no_token FROM google_connections g JOIN businesses b ON b.id=g.business_id ORDER BY b.name"),
    images: readdirSync(media).length
  };
}

async function main() {
  // The guard fails closed before any database is touched.
  assert.throws(() => assertSeedable({ DATABASE_URL: "postgres://u:p@localhost:5432/d" }), /MOBILE_DEV_AUTH/);
  assert.throws(() => assertSeedable({ ...DEV, NODE_ENV: "production", DATABASE_URL: "postgres://u:p@localhost:5432/d" }), /production/);
  assert.throws(() => assertSeedable({ ...DEV }), /DATABASE_URL is not set/);
  assert.throws(() => assertSeedable({ ...DEV, DATABASE_URL: "not a url" }), /not a valid URL/);
  for (const remote of ["postgres://u:p@db.example.com:5432/d", "postgres://u:p@10.0.0.5/d", "postgres://u:p@postgres.internal/d", "postgres://u:p@localhost.example.com/d"]) {
    assert.throws(() => assertSeedable({ ...DEV, DATABASE_URL: remote }), /not a local development database/, remote);
  }
  for (const local of ["postgres://u:p@localhost:55432/d", "postgres://u:p@127.0.0.1/d", "postgres://u:p@[::1]:5432/d", "postgresql://u:p@postgres:5432/d", "postgres:///d"]) {
    assert.doesNotThrow(() => assertSeedable({ ...DEV, DATABASE_URL: local }), local);
  }

  // The deploy guard: every condition is required, production hosts are refused even
  // when listed, and the repo's documented demo password is never accepted.
  assert.equal(assertDeploySeedable(DEPLOY), DEPLOY_PASSWORD);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, DEMO_SEED: undefined }), /DEMO_SEED is not 1/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, APP_ENV: "prod" }), /APP_ENV must be dev/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, APP_ENV: undefined }), /APP_ENV must be dev/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, NEXTAUTH_URL: "not a url" }), /NEXTAUTH_URL is not a valid URL/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, DEMO_SEED_HOSTS: "" }), /not listed in DEMO_SEED_HOSTS/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, NEXTAUTH_URL: "https://other.example.invalid" }), /not listed in DEMO_SEED_HOSTS/);
  for (const prod of ["praiseloop.ca", "app.praiseloop.ca", "www.praiseloop.ca"]) {
    assert.throws(() => assertDeploySeedable({ ...DEPLOY, NEXTAUTH_URL: `https://${prod}`, DEMO_SEED_HOSTS: prod }), /production host/, prod);
  }
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, DATABASE_URL: "postgres://u:p@db.example.com:5432/d" }), /not a local development database/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, DEMO_SEED_PASSWORD: "synthetic-demo-password-159" }), /documented in the repo/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, DEMO_SEED_PASSWORD: "short" }), /password rules/);
  assert.throws(() => assertDeploySeedable({ ...DEPLOY, DEMO_SEED_PASSWORD: undefined }), /password rules/);
  // The local seeder still refuses a production build even with the deploy flags set.
  assert.throws(() => assertSeedable({ ...DEPLOY, MOBILE_DEV_AUTH: "1" }), /production/);

  if (!process.env.TEST_DATABASE_URL) {
    console.log("Dev seed database tests skipped: set TEST_DATABASE_URL");
    return;
  }

  const media = mkdtempSync(join(tmpdir(), "dev-seed-media-"));
  const saved = { MOBILE_DEV_AUTH: process.env.MOBILE_DEV_AUTH, MEDIA_ROOT: process.env.MEDIA_ROOT, NODE_ENV: process.env.NODE_ENV };
  try {
    await databaseFixture(async client => {
      process.env.MOBILE_DEV_AUTH = "1";
      process.env.MEDIA_ROOT = media;
      (process.env as Record<string, string>).NODE_ENV = "development";

      // A real owner's data, which the seeder must never touch.
      await client.query("INSERT INTO auth_users(id,email) VALUES('real-owner','real@example.invalid')");
      await client.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Real Bakery','UTC','real-owner')");
      await client.query("INSERT INTO owner_plans(owner_id,plan) VALUES('real-owner','pro')");
      const before = (await client.query("SELECT count(*) n FROM businesses")).rows[0].n;

      // A non-local database is refused with nothing written.
      await assert.rejects(runSeed({ ...DEV, DATABASE_URL: "postgres://u:p@db.example.com:5432/d" }), /not a local development database/);
      assert.equal((await client.query("SELECT count(*) n FROM businesses")).rows[0].n, before);

      const first = await runSeed();
      const one = await snapshot(client, media);

      assert.deepEqual(first.owners, { "dev-owner": "pro", "dev-owner-business": "business", "dev-owner-free": "free", "dev-owner-email": "free", "dev-owner-password": "free" });
      assert.deepEqual(one.methods.map(m => [m.owner_id, m.provider, m.email]), [
        ["dev-owner", "google", "demo@praiseloop.invalid"],
        ["dev-owner-business", "google", "demo-business@praiseloop.invalid"],
        ["dev-owner-email", "email", "demo-email@praiseloop.invalid"],
        ["dev-owner-free", "google", "demo-free@praiseloop.invalid"],
        ["dev-owner-password", "email", "demo-password@praiseloop.invalid"]
      ], "each demo owner has a synthetic method to walk the account screen");
      assert.deepEqual(one.passwords, [{
        owner_id: "dev-owner-password",
        email: "demo-password@praiseloop.invalid",
        scrypt_n: 16384,
        scrypt_r: 8,
        scrypt_p: 1,
        key_length: 32,
        verified: true
      }], "the password demo owner has one verified synthetic credential with its hash parameters");
      assert.doesNotMatch(JSON.stringify(one.passwords), /synthetic-demo-password-159/);
      assert.equal(first.businesses.length, SEED_BUSINESSES.length);
      const seeded = one.businesses.filter(b => b.owner_id !== "real-owner");
      assert.deepEqual(seeded.map(b => b.name).sort(), SEED_BUSINESSES.map(b => b.name).sort());
      assert.equal(seeded.every(b => b.name.startsWith("Demo — ")), true);
      assert.deepEqual(first.businesses.map(b => b.reviews), [21, 24, 17, 21], "every CSV row is imported");
      assert.deepEqual(
        [...new Set(seeded.map(b => b.brand_colors.template))].sort(),
        [...QUOTE_TEMPLATES].sort(),
        "the dev seed shows every quote-card design"
      );
      assert.deepEqual(one.businesses.filter(b => b.owner_id === "dev-owner").map(b => b.name), ["Demo — Copper Kettle Café"], "the Pro demo keeps one business under its new limit");
      assert.deepEqual(one.businesses.filter(b => b.owner_id === "dev-owner-business").map(b => b.name), ["Demo — Copper Kettle Café Riverside", "Demo — Hespeler Powder Coating"], "the extra Pro businesses moved to the Business demo");
      assert.equal((await entitlementsFor("dev-owner")).plan, "pro");
      assert.equal((await entitlementsFor("dev-owner-business")).plan, "business");
      assert.equal((await entitlementsFor("dev-owner-business")).source, "stripe", "the Business demo shows a web subscription");
      assert.equal((await entitlementsFor("dev-owner-free")).plan, "free");
      assert.equal((await entitlementsFor("dev-owner-email")).plan, "free");
      assert.deepEqual(one.subscriptions, [{ owner_id: "dev-owner-business", provider: "fake", external_id: "dev-seed-business", plan: "business", status: "active" }]);
      assert.equal(one.plans.some(p => p.owner_id === "dev-owner-business"), false, "the subscription demo has no same-plan manual grant");
      assert.equal((await client.query("SELECT count(*)::int n FROM auth_accounts WHERE provider='email' AND owner_id='dev-owner-email'")).rows[0].n, 1);
      assert.equal(one.owners.every(o => String(o.email).endsWith(".invalid")), true, "synthetic emails only");
      assert.equal(one.owners.every(o => o.posting_reminder_enabled === true), true, "local demo owners keep reminders on");
      assert.equal(one.owners.find(o => o.id === "dev-owner-free")!.name, null, "the Free demo owner has no name for the profile empty state");
      assert.equal(one.owners.find(o => o.id === "dev-owner")!.name, "Demo Owner");

      // Reviews span ratings and dates; the Hespeler CSV came in through the same import.
      const ratings = new Set(one.reviews.map(r => r.rating));
      assert.deepEqual([...ratings].sort(), [1, 2, 3, 4, 5]);
      assert.ok(one.reviews.every(r => r.canonical && /^sample-(cafe|hpc|bike)-\d{3}$/.test(r.source_review_id)));
      assert.ok(new Set(one.reviews.map(r => String(r.reviewed_at.getUTCFullYear()) + r.reviewed_at.getUTCMonth())).size >= 4, "reviews span several months");

      // Results card (#322): every demo business has something to show in both periods.
      const demoIds = (await client.query("SELECT id FROM businesses WHERE name LIKE 'Demo — %' ORDER BY id")).rows;
      assert.equal(demoIds.length, SEED_BUSINESSES.length);
      for (const { id } of demoIds) {
        const thisMonth = await resultsFor(Number(id), "this_month");
        const lastMonth = await resultsFor(Number(id), "last_month");
        assert.equal(thisMonth.empty, false, "demo results are not empty");
        assert.ok(thisMonth.posts.made > 0 && thisMonth.posts.posted > 0, "made and posted counts are non-zero this month");
        assert.ok(thisMonth.reviews.new > 0 && lastMonth.reviews.new > 0, "reviews span this and last month");
      }
      assert.ok(one.drafts.some(d => d.status === "shared" && d.has_shared_at), "a shared post has shared_at");

      // Every lifecycle status is present, quotes are verbatim, and images exist where a draft has one.
      const statuses = new Set(one.drafts.map(d => d.status));
      assert.deepEqual([...statuses].sort(), ["approved", "archived", "draft", "failed", "shared"]);
      const reviewText = new Map(one.reviews.map(r => [`${r.name}/${r.source_review_id}`, r.text as string]));
      for (const d of one.drafts) {
        assert.ok(reviewText.get(`${d.name}/${d.source_review_id}`)!.includes(d.quote_text), `${d.source_review_id} quote is verbatim`);
        assert.equal(d.has_image, d.status !== "failed");
        assert.equal(d.caption_text === "", d.status === "failed");
        assert.equal(d.has_shared_at, d.status === "shared");
      }
      assert.equal(one.drafts.filter(d => d.status === "failed").every(d => d.job === "failed:3" && d.audit_note === "generation_failed"), true);
      assert.equal(one.images, one.drafts.filter(d => d.has_image).length, "one rendered file per imaged draft");
      for (const file of readdirSync(media)) assert.ok(file.endsWith(".png"));
      assert.equal(one.tokens.length, 1);
      assert.deepEqual(one.google, [], "no demo owner has a fake Google connection");
      assert.equal(one.periods.length, SEED_BUSINESSES.length);
      assert.ok(one.periods.find(p => p.name.includes("Harbour"))!.target <= 1, "the Free business is capped at its plan");
      assert.match(one.businesses.find(b => b.name.includes("Copper Kettle"))!.brand_voice, /Warm, neighbourly/, "the Pro demo business has a sample voice");
      assert.equal(one.businesses.filter(b => b.name.startsWith("Demo — ") && !b.name.includes("Copper Kettle")).every(b => b.brand_voice === null), true, "the other demo businesses keep the tone fallback");

      // The seeded rows are the only ones changed.
      assert.equal((await client.query("SELECT count(*) n FROM businesses WHERE owner_id='real-owner'")).rows[0].n, "1");
      assert.equal((await client.query("SELECT plan FROM owner_plans WHERE owner_id='real-owner'")).rows[0].plan, "pro");

      // Running it again changes nothing a person can see.
      const second = await runSeed();
      const two = await snapshot(client, media);
      assert.deepEqual(second, first);
      assert.deepEqual(two, one);
      assert.equal((await client.query("SELECT count(*) n FROM businesses")).rows[0].n, String(Number(before) + SEED_BUSINESSES.length));
      assert.equal((await client.query("SELECT count(*) n FROM businesses WHERE owner_id='real-owner'")).rows[0].n, "1");

      // Deploy mode (#300) on a production build: a refused guard writes nothing, then a
      // run gives every demo owner the environment password and turns the weekly email off.
      const fixtureDb = process.env.DATABASE_URL;
      const deployEnv = { ...DEPLOY, DATABASE_URL: fixtureDb };
      await assert.rejects(runSeed({ ...deployEnv, APP_ENV: "prod" }, "deploy"), /APP_ENV must be dev/);
      assert.deepEqual(await snapshot(client, media), one);
      await client.query("UPDATE password_credentials SET failed_attempts=3, locked_until=now() + interval '1 hour' WHERE owner_id='dev-owner-password'");
      const deployed = await runSeed(deployEnv, "deploy");
      assert.deepEqual(deployed.businesses, first.businesses, "deploy mode seeds the same synthetic data");
      const credentials = (await client.query("SELECT owner_id,email,failed_attempts,locked_until FROM password_credentials ORDER BY owner_id")).rows;
      assert.deepEqual(credentials.map(c => c.owner_id), ["dev-owner", "dev-owner-business", "dev-owner-email", "dev-owner-free", "dev-owner-password"]);
      assert.ok(credentials.every(c => c.failed_attempts === 0 && c.locked_until === null), "a deploy clears lockouts from earlier testing");
      const { signInWithPassword } = require("../../lib/passwordAuth");
      assert.deepEqual(await signInWithPassword("demo-business@praiseloop.invalid", DEPLOY_PASSWORD, "203.0.113.30"), { ok: true, ownerId: "dev-owner-business" });
      assert.equal((await signInWithPassword("demo-password@praiseloop.invalid", "synthetic-demo-password-159", "203.0.113.31")).ok, false, "the repo password no longer works after a deploy seed");
      assert.equal((await client.query("SELECT count(*)::int n FROM auth_users WHERE id LIKE 'dev-owner%' AND weekly_email_enabled")).rows[0].n, 0);
      assert.equal((await client.query("SELECT count(*)::int n FROM auth_users WHERE id LIKE 'dev-owner%' AND posting_reminder_enabled")).rows[0].n, 0);
      assert.equal((await client.query("SELECT count(*) n FROM businesses WHERE owner_id='real-owner'")).rows[0].n, "1", "deploy mode leaves real owners alone");
      assert.equal((await client.query("SELECT count(*)::int n FROM password_credentials WHERE owner_id='real-owner'")).rows[0].n, 0);
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(media, { recursive: true, force: true });
  }

  console.log("dev seed tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
