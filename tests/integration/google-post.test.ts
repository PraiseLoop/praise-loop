import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { databaseFixture } from "../support/db-fixture";
import { sessionHash } from "../../lib/auth-adapter";
import { connect } from "../../lib/integrations/googleReviews";
import { GoogleApiError, type GoogleLocalPostInput } from "../../lib/integrations/googleBusiness";
import { resolvePublicImage } from "../../lib/services/postingWorker";
import {
  googlePostingAvailable, googlePostTick, requestGooglePost, resolveGooglePost,
  GOOGLE_POST_LATE_MS, GOOGLE_POST_STALE_MS, GOOGLE_POST_GIVE_UP_MS
} from "../../lib/services/googlePosts";

// "Post to Google" (#312 part 2). Google is always a fake; global fetch fails the test.
process.env.LOG_LEVEL = "error";
const ENV = {
  GOOGLE_REVIEW_SYNC: "1", GOOGLE_CLIENT_ID: "synthetic-client", GOOGLE_CLIENT_SECRET: "synthetic-secret",
  GOOGLE_TOKEN_KEY: randomBytes(32).toString("base64"), NEXTAUTH_URL: "https://app.example.invalid", POSTING_MODE: "live"
};
Object.assign(process.env, ENV);
const LOCATION = "accounts/1/locations/2";
const NAME = `${LOCATION}/localPosts/p1`;

type Fake = {
  posts: (GoogleLocalPostInput & { location: string })[]; polls: number;
  state: string; pollState: string; refreshError?: Error; createError?: Error;
};
function fakeGoogle(overrides: Partial<Fake> = {}) {
  const fake: Fake = { posts: [], polls: 0, state: "PROCESSING", pollState: "LIVE", ...overrides };
  const client = {
    async refreshAccessToken() { if (fake.refreshError) throw fake.refreshError; return "synthetic-access"; },
    async createLocalPost(_token: string, location: string, input: GoogleLocalPostInput) {
      fake.posts.push({ ...input, location });
      if (fake.createError) throw fake.createError;
      return { name: NAME, state: fake.state, searchUrl: "https://search.google.example/p1" };
    },
    async getLocalPost() { fake.polls += 1; return { state: fake.pollState }; }
  };
  return { fake, client };
}

async function main() {
  const root = mkdtempSync(join(tmpdir(), "google-post-"));
  process.env.MEDIA_ROOT = root;
  writeFileSync(join(root, "draft-1-0123456789abcdef0123.png"), await sharp({ create: { width: 1080, height: 1080, channels: 3, background: "#123456" } }).png().toBuffer());
  const IMAGE_PATH = "/api/media/draft-1-0123456789abcdef0123.png";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("no real network"); }) as typeof fetch;
  try {
    await databaseFixture(async (c) => {
      let n = 0;
      async function seed(o: { plan?: string; status?: string; connected?: boolean } = {}) {
        n += 1;
        const owner = `owner-${n}`, session = `session-${n}`;
        await c.query("INSERT INTO auth_users(id,email) VALUES($1,$2)", [owner, `${owner}@example.invalid`]);
        await c.query("INSERT INTO auth_sessions VALUES($1,$2,now()+interval '1 hour')", [sessionHash(session), owner]);
        if ((o.plan ?? "pro") !== "free") await c.query("INSERT INTO owner_plans(owner_id,plan,source) VALUES($1,$2,'manual')", [owner, o.plan ?? "pro"]);
        const businessId = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic café','UTC',$1) RETURNING id", [owner])).rows[0].id);
        if (o.connected ?? true) await connect(owner, businessId, LOCATION, "synthetic-refresh", "Synthetic café");
        const draft = (await c.query("INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status) VALUES($1,'Synthetic quote','Synthetic caption',$2,$3) RETURNING id,version", [businessId, IMAGE_PATH, o.status ?? "approved"])).rows[0];
        return { owner, session, businessId, draftId: Number(draft.id), version: Number(draft.version) };
      }
      type Seeded = Awaited<ReturnType<typeof seed>>;
      const ask = (s: Seeded) => requestGooglePost(s.owner, s.draftId, s.version);
      const row = async (s: Seeded) => (await c.query("SELECT * FROM google_posts WHERE draft_id=$1", [s.draftId])).rows[0];
      const draft = async (s: Seeded) => (await c.query("SELECT status,version FROM draft_posts WHERE id=$1", [s.draftId])).rows[0];
      const start = Date.now();
      let clock = start;
      const tick = (client: ReturnType<typeof fakeGoogle>["client"], mode?: "off" | "draft" | "live") =>
        googlePostTick({ client, mode, now: () => clock });
      const clear = () => c.query("DELETE FROM google_posts");

      // Every write path re-checks gate, plan, ownership, status, version and connection.
      const free = await seed({ plan: "free" });
      assert.equal((await ask(free)).status, 403);
      const unapproved = await seed({ status: "draft" });
      assert.equal((await ask(unapproved)).status, 409);
      const unconnected = await seed({ connected: false });
      assert.equal((await ask(unconnected)).status, 409);
      const ok = await seed();
      assert.equal((await requestGooglePost(free.owner, ok.draftId, ok.version)).status, 404, "another owner's draft");
      assert.equal((await requestGooglePost(ok.owner, ok.draftId, ok.version + 1)).status, 409);
      assert.equal((await requestGooglePost(ok.owner, ok.draftId, ok.version, { env: { ...ENV, POSTING_MODE: "off" } })).status, 503);
      assert.equal((await requestGooglePost(ok.owner, ok.draftId, ok.version, { env: { ...ENV, GOOGLE_REVIEW_SYNC: "" } })).status, 503);
      assert.equal((await c.query("SELECT count(*)::int AS n FROM google_posts")).rows[0].n, 0);
      assert.equal(await googlePostingAvailable(ok.owner, ok.businessId), true);
      assert.equal(await googlePostingAvailable(free.owner, free.businessId), false);
      assert.equal(await googlePostingAvailable(unconnected.owner, unconnected.businessId), false);

      // Asking queues only: nothing reaches Google, the draft stays approved, and a second click is refused.
      let g = fakeGoogle();
      assert.equal((await ask(ok)).status, 202);
      assert.equal((await ask(ok)).status, 409);
      assert.equal((await row(ok)).state, "queued");
      assert.equal(g.fake.posts.length, 0);

      // The worker sends it once with a fetchable image link; PROCESSING is polled until LIVE.
      await tick(g.client);
      assert.equal(g.fake.posts.length, 1);
      assert.equal(g.fake.posts[0].location, LOCATION);
      assert.equal(g.fake.posts[0].summary, "Synthetic caption");
      const token = /^https:\/\/app\.example\.invalid\/api\/public-media\/([A-Za-z0-9_-]{43})\.jpg$/.exec(g.fake.posts[0].imageUrl)?.[1];
      assert.ok(token, g.fake.posts[0].imageUrl);
      assert.ok(await resolvePublicImage(token, "jpg"), "Google can fetch the image while it processes");
      assert.equal((await row(ok)).state, "processing");
      assert.equal((await row(ok)).post_name, NAME);
      await tick(g.client);
      assert.equal(g.fake.polls, 0, "not polled before its time");
      clock += 2 * 60_000;
      await tick(g.client);
      assert.equal((await row(ok)).state, "live");
      assert.equal(await resolvePublicImage(token, "jpg"), null, "the link is revoked once settled");
      assert.deepEqual(await draft(ok), { status: "approved", version: ok.version }, "the card stays where it was");
      await tick(g.client);
      assert.equal(g.fake.posts.length, 1);
      assert.equal((await ask(ok)).status, 409, "a live post is never sent twice");
      await clear();

      // REJECTED is shown, and the owner may try again.
      const rejected = await seed();
      g = fakeGoogle({ state: "REJECTED" });
      await ask(rejected); await tick(g.client);
      assert.equal((await row(rejected)).state, "rejected");
      assert.equal((await ask(rejected)).status, 202);
      await clear();

      // Test mode preflights and sends nothing.
      const test = await seed();
      g = fakeGoogle();
      await ask(test); await tick(g.client, "draft");
      assert.equal((await row(test)).state, "drafted");
      assert.equal(g.fake.posts.length, 0);
      await clear();

      // Off sends nothing and keeps the request; too old a request is not sent late.
      const late = await seed();
      clock = Date.now();
      await ask(late); await tick(g.client, "off");
      assert.equal((await row(late)).state, "queued");
      clock += GOOGLE_POST_LATE_MS + 60_000;
      await tick(g.client);
      assert.equal((await row(late)).error_code, "late");
      assert.equal(g.fake.posts.length, 0);
      clock = Date.now();
      await clear();

      // A change of mind before sending wins: edit, unapprove, skip, lapsed plan, disconnect.
      for (const [sql, code] of [
        ["UPDATE draft_posts SET caption_text='Edited' WHERE id=$1", "draft_changed"],
        ["UPDATE draft_posts SET status='draft' WHERE id=$1", "draft_changed"],
        ["UPDATE draft_posts SET status='archived' WHERE id=$1", "draft_changed"],
        ["DELETE FROM owner_plans WHERE owner_id=(SELECT b.owner_id FROM draft_posts d JOIN businesses b ON b.id=d.business_id WHERE d.id=$1)", "plan_required"],
        ["UPDATE google_connections SET status='disconnected',encrypted_refresh_token=NULL WHERE business_id=(SELECT business_id FROM draft_posts WHERE id=$1)", "not_connected"]
      ]) {
        const s = await seed();
        g = fakeGoogle();
        await ask(s); await c.query(sql, [s.draftId]); await tick(g.client);
        assert.equal((await row(s)).error_code, code, sql);
        assert.equal(g.fake.posts.length, 0, sql);
        await clear();
      }

      // Failures. A failure after the create call is unknown and never resent.
      for (const [createError, state, code] of [
        [new GoogleApiError(0, "network"), "unknown", "ambiguous"],
        [new GoogleApiError(500, "google_http_500"), "unknown", "ambiguous"],
        [new GoogleApiError(200, "bad_response"), "unknown", "ambiguous"],
        [new GoogleApiError(403, "google_http_403"), "error", "no_access"],
        [new GoogleApiError(400, "google_http_400"), "error", "refused"]
      ] as const) {
        const s = await seed();
        g = fakeGoogle({ createError });
        await ask(s); await tick(g.client);
        clock += 60 * 60_000; await tick(g.client);
        assert.deepEqual([(await row(s)).state, (await row(s)).error_code], [state, code], createError.code);
        assert.equal(g.fake.posts.length, 1);
        clock = Date.now();
        await clear();
      }

      // The owner settles an unknown outcome; only "not posted" allows another try.
      for (const posted of [true, false]) {
        const s = await seed();
        g = fakeGoogle({ createError: new GoogleApiError(0, "network") });
        await ask(s); await tick(g.client);
        assert.equal((await ask(s)).status, 409);
        assert.equal((await resolveGooglePost(free.owner, s.draftId, posted)).status, 404);
        assert.equal((await resolveGooglePost(s.owner, s.draftId, posted)).status, 200);
        assert.equal((await ask(s)).status, posted ? 409 : 202);
        await clear();
      }

      // Rate limited: wait, then retry, within a bound.
      const limited = await seed();
      g = fakeGoogle({ createError: new GoogleApiError(429, "google_http_429", 120_000) });
      await ask(limited); await tick(g.client); await tick(g.client);
      assert.equal(g.fake.posts.length, 1);
      for (let i = 0; i < 10; i++) { clock += 10 * 60_000; await tick(g.client); }
      assert.equal(g.fake.posts.length, 5);
      assert.equal((await row(limited)).error_code, "rate_limited");
      clock = Date.now();
      await clear();

      // Revoked consent marks the connection and posts nothing.
      const revoked = await seed();
      g = fakeGoogle({ refreshError: new GoogleApiError(400, "invalid_grant") });
      await ask(revoked); await tick(g.client);
      assert.equal((await row(revoked)).error_code, "needs_reconnect");
      assert.equal((await c.query("SELECT status FROM google_connections WHERE business_id=$1", [revoked.businessId])).rows[0].status, "revoked");
      await clear();

      // A crash mid-call and a post Google never settles both end as unknown.
      const crashed = await seed();
      await ask(crashed);
      await c.query("UPDATE google_posts SET state='submitting',updated_at=$2 WHERE draft_id=$1", [crashed.draftId, new Date(clock - GOOGLE_POST_STALE_MS - 1000)]);
      g = fakeGoogle();
      await tick(g.client);
      assert.equal((await row(crashed)).state, "unknown");
      assert.equal(g.fake.posts.length, 0);
      await clear();
      const stuck = await seed();
      g = fakeGoogle({ pollState: "PROCESSING" });
      await ask(stuck); await tick(g.client);
      clock += GOOGLE_POST_GIVE_UP_MS + 60_000;
      await tick(g.client);
      assert.equal((await row(stuck)).state, "unknown");
      clock = Date.now();
      await clear();

      // Turning the gate off must not leave a sent post "checking" for ever.
      const orphan = await seed();
      g = fakeGoogle();
      await ask(orphan); await tick(g.client);
      clock += GOOGLE_POST_GIVE_UP_MS + 60_000;
      await tick(g.client, "off");
      assert.equal((await row(orphan)).state, "unknown");
      assert.equal(g.fake.polls, 0);
      clock = Date.now();
      await clear();

      // Without an https address Google cannot fetch the image, so nothing is offered.
      const plain = await seed();
      const http = { ...ENV, NEXTAUTH_URL: "http://localhost:3000" };
      assert.equal(await googlePostingAvailable(plain.owner, plain.businessId, http), false);
      assert.equal((await requestGooglePost(plain.owner, plain.draftId, plain.version, { env: http })).status, 503);

      // A request that ran out of time while waiting on a rate limit says so.
      const slow = await seed();
      g = fakeGoogle({ createError: new GoogleApiError(429, "google_http_429", 3_600_000) });
      await ask(slow); await tick(g.client);
      clock += GOOGLE_POST_LATE_MS + 60_000;
      await tick(g.client);
      assert.equal((await row(slow)).error_code, "rate_limited");
      clock = Date.now();
      await clear();

      // Consent revoked while Google is still checking: ask for a reconnect and let the owner look.
      const lost = await seed();
      g = fakeGoogle();
      await ask(lost); await tick(g.client);
      g.fake.refreshError = new GoogleApiError(400, "invalid_grant");
      clock += 2 * 60_000;
      await tick(g.client);
      assert.equal((await row(lost)).state, "unknown");
      assert.equal((await c.query("SELECT status FROM google_connections WHERE business_id=$1", [lost.businessId])).rows[0].status, "revoked");
      clock = Date.now();
      await clear();

      // The route: owner only, explicit confirmation, and the drafts list carries the status.
      const web = await seed(), other = await seed();
      const { POST } = require("../../app/api/drafts/google-post/route");
      const list = require("../../app/api/drafts/route").GET;
      const post = (session: string, body: unknown) => POST(new NextRequest("https://app.example.invalid/api/drafts/google-post", {
        method: "POST", headers: { cookie: `next-auth.session-token=${session}`, origin: "https://app.example.invalid", "content-type": "application/json" }, body: JSON.stringify(body)
      }));
      assert.equal((await post(other.session, { draftPostId: web.draftId, version: web.version, confirm: true })).status, 404);
      assert.equal((await post(web.session, { draftPostId: web.draftId, version: web.version })).status, 400);
      assert.equal((await post(web.session, { draftPostId: web.draftId, version: web.version, confirm: true })).status, 202);
      const listed = await (await list(new NextRequest(`https://app.example.invalid/api/drafts?businessId=${web.businessId}`, { headers: { cookie: `next-auth.session-token=${web.session}` } }))).json();
      assert.equal(listed.drafts[0].google_available, true);
      assert.equal(listed.drafts[0].google_state, "queued");
      assert.equal(listed.drafts[0].google_outdated, false);
      await c.query("UPDATE draft_posts SET caption_text='Edited since' WHERE id=$1", [web.draftId]);
      const edited = await (await list(new NextRequest(`https://app.example.invalid/api/drafts?businessId=${web.businessId}`, { headers: { cookie: `next-auth.session-token=${web.session}` } }))).json();
      assert.equal(edited.drafts[0].google_outdated, true);
      assert.equal(JSON.stringify(listed).includes("image_token_hash"), false);
    });
  } finally {
    globalThis.fetch = realFetch;
    rmSync(root, { recursive: true, force: true });
  }
}

main().then(() => console.log("google post tests passed"));
