import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { NextRequest } from "next/server";
import { databaseFixture } from "../support/db-fixture";
import {
  hashImageToken,
  IMAGE_TOKEN_PATTERN,
  LATE_WINDOW_MS,
  newImageToken,
  postingMode,
  postingTick,
  publicImageUrl,
  publicMetaImageUrl,
  resolvePublicImage,
  STALE_SUBMITTING_MS
} from "../../lib/services/postingWorker";
import type { MetaContainerStatusReceipt, MetaPage, MetaPublishInput, MetaPublishReceipt, MetaPublishingClient } from "../../lib/integrations/metaPublishing";
import type { PostStatusReceipt } from "../../lib/integrations/scheduler";
import { GET as publicMedia } from "../../app/api/public-media/[name]/route";

// Shared posting-worker rules after the 2026-11-27 provider removal: the gate,
// lateness, plan enforcement, re-checks under the claim lock, the public media
// link and fail-closed handling of legacy claims. Meta publishing details are
// covered in tests/integration/meta-publish.test.ts. No test can reach a live provider:
// the client is injected and global fetch fails the test.
process.env.LOG_LEVEL = "error";
const ENV = { NEXTAUTH_URL: "https://app.example.invalid" };
const PAGE: MetaPage = {
  id: "page-synthetic", name: "Synthetic Page", accessToken: "synthetic",
  instagramBusinessAccountId: "ig-synthetic", tasks: ["CREATE_CONTENT"]
};

class FakeMeta implements MetaPublishingClient {
  calls: string[] = [];
  async listPages(): Promise<MetaPage[]> { return [PAGE]; }
  async createInstagramContainer(_page: MetaPage, _input: MetaPublishInput): Promise<{ containerId: string }> { this.calls.push("create"); return { containerId: "container-1" }; }
  async publishInstagramContainer(_page: MetaPage, id: string): Promise<MetaPublishReceipt> { this.calls.push(`publish:${id}`); return { provider: "meta", externalId: "ig-1", status: "published" }; }
  async getContainerStatus(_page: MetaPage, _id: string): Promise<MetaContainerStatusReceipt> { return { status: "finished", externalId: null, externalLink: null }; }
  async publishInstagramImage(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt> { const { containerId } = await this.createInstagramContainer(page, input); return this.publishInstagramContainer(page, containerId); }
  async publishPagePhoto(): Promise<MetaPublishReceipt> { this.calls.push("facebook"); return { provider: "meta", externalId: "fb-1", status: "published" }; }
  async getPostStatus(): Promise<PostStatusReceipt> { return { status: "published", externalLink: null, sentAt: null, errorMessage: null }; }
}

async function main() {
  // The gate: anything but draft/live is off, including typos and case games.
  assert.equal(postingMode({}), "off");
  for (const v of ["", "OFF", "on", "true", "1", "livee", " "]) assert.equal(postingMode({ BUFFER_POSTING_MODE: v }), "off", v);
  assert.equal(postingMode({ BUFFER_POSTING_MODE: "draft" }), "draft", "the legacy fallback still works");
  assert.equal(postingMode({ POSTING_MODE: "live", BUFFER_POSTING_MODE: "off" }), "live");
  assert.equal(postingMode({ POSTING_MODE: "off", BUFFER_POSTING_MODE: "live" }), "off", "the documented name wins");
  assert.equal(postingMode({ POSTING_MODE: " Live " }), "live");
  // Image links are https only; Meta uses the JPEG variant, private media uses PNG.
  assert.equal(publicImageUrl("T", { NEXTAUTH_URL: "http://localhost:3000" }), null);
  assert.equal(publicImageUrl("T", { NEXTAUTH_URL: "https://u:p@app.example.invalid" }), null);
  assert.equal(publicImageUrl("T", {}), null);
  assert.equal(publicImageUrl("T", ENV), "https://app.example.invalid/api/public-media/T.png");
  assert.equal(publicMetaImageUrl("T", ENV), "https://app.example.invalid/api/public-media/T.jpg");

  const root = mkdtempSync(join(tmpdir(), "posting-worker-"));
  process.env.MEDIA_ROOT = root;
  const IMAGE = "draft-1-0123456789abcdef0123.png";
  const IMAGE_PATH = `/api/media/${IMAGE}`;
  writeFileSync(join(root, IMAGE), await sharp({ create: { width: 1080, height: 1080, channels: 3, background: "#123456" } }).png().toBuffer());
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("no real network in the posting tests"); }) as typeof fetch;
  try {
    await databaseFixture(async (c) => {
      let n = 0;
      let meta = new FakeMeta();
      const NOW = Math.floor(Date.now() / 1000) * 1000;
      let clock = NOW; // expiry is compared against the database clock
      const tick = (mode: "off" | "draft" | "live", env = ENV) => postingTick({
        mode, env, now: () => clock,
        meta: { client: meta, pageFor: async () => ({ page: PAGE, encryptedPageToken: "v1.synthetic" }) }
      });

      async function seed(o: {
        due?: number; state?: string; provider?: string | null; draft?: string;
        target?: boolean; pageStatus?: string; connectionStatus?: string;
        plan?: "free" | "pro" | "business"; expires?: string;
      } = {}) {
        n += 1;
        const owner = `owner-${n}`;
        await c.query("INSERT INTO auth_users(id,email) VALUES($1,$2)", [owner, `${owner}@example.invalid`]);
        const plan = o.plan ?? "pro";
        if (plan !== "free" || o.expires) {
          await c.query("INSERT INTO owner_plans(owner_id,plan,source,expires_at) VALUES($1,$2,'manual',$3)", [owner, plan, o.expires ?? null]);
        }
        const business = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic','UTC',$1) RETURNING id", [owner])).rows[0].id);
        const conn = Number((await c.query("INSERT INTO meta_connections(owner_id,status) VALUES($1,$2) RETURNING id", [owner, o.connectionStatus ?? "active"])).rows[0].id);
        const page = Number((await c.query("INSERT INTO meta_pages(connection_id,page_id,name,encrypted_page_token,instagram_business_account_id,tasks,status) VALUES($1,'page-1','Synthetic','v1.synthetic','ig-1',ARRAY['CREATE_CONTENT'],$2) RETURNING id", [conn, o.pageStatus ?? "active"])).rows[0].id);
        if (o.target !== false) await c.query("INSERT INTO business_meta_targets(business_id,meta_page_id,target) VALUES($1,$2,'instagram')", [business, page]);
        const instant = new Date(clock + (o.due ?? -60_000)).toISOString();
        const draft = Number((await c.query("INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status,scheduled_for) VALUES($1,'Q','Synthetic caption',$2,$3,$4) RETURNING id", [business, IMAGE_PATH, o.draft ?? "scheduled", instant])).rows[0].id);
        await c.query("INSERT INTO posting_slot_claims(business_id,instant,draft_id,state,provider,provider_target) VALUES($1,$2,$3,$4,$5,'instagram')", [business, instant, draft, o.state ?? "queued", o.provider === undefined ? "meta" : o.provider]);
        return draft;
      }
      const claim = async (d: number) => (await c.query("SELECT * FROM posting_slot_claims WHERE draft_id=$1", [d])).rows[0];
      const status = async (d: number) => (await c.query("SELECT status FROM draft_posts WHERE id=$1", [d])).rows[0].status;
      const reset = async () => { await c.query("DELETE FROM posting_slot_claims"); await c.query("DELETE FROM businesses"); await c.query("DELETE FROM auth_users"); meta = new FakeMeta(); clock = NOW; };

      // 1. OFF never calls a provider, even for a due, valid post.
      let d = await seed(); let r = await tick("off");
      assert.equal(r.mode, "off"); assert.deepEqual(meta.calls, []); assert.equal((await claim(d)).state, "queued"); assert.equal(await status(d), "scheduled");
      await reset();

      // 2. DRAFT is a preflight only: nothing is created or published, the draft returns to Approved.
      d = await seed(); r = await tick("draft");
      assert.equal(r.drafted, 1);
      let row = await claim(d);
      assert.deepEqual([row.state, row.mode], ["drafted", "draft"]);
      assert.equal(await status(d), "approved", "test mode never publishes");
      assert.deepEqual(meta.calls, []);
      await reset();

      // 3. Not due yet: untouched. 4. Late: not sent late.
      d = await seed({ due: 30 * 60_000 }); await tick("live");
      assert.deepEqual(meta.calls, []); assert.equal((await claim(d)).state, "queued");
      await reset();
      d = await seed({ due: -(LATE_WINDOW_MS + 60_000) }); r = await tick("live");
      assert.equal(r.missed, 1); row = await claim(d);
      assert.deepEqual([row.state, row.error_code], ["missed", "late"]); assert.equal(await status(d), "failed");
      await reset();

      // 5. Everything is re-checked under the claim lock; a failed check never reaches Meta.
      const refused: [string, Parameters<typeof seed>[0]][] = [
        ["not_connected", { target: false }],
        ["needs_reconnect", { connectionStatus: "needs_reconnect" }],
        ["needs_reconnect", { pageStatus: "needs_reconnect" }],
        ["draft_unavailable", { draft: "approved" }],
        ["provider_removed", { provider: "buffer" }]
      ];
      for (const [code, options] of refused) {
        d = await seed(options); r = await tick("live");
        assert.equal(r.failed, 1, code);
        assert.deepEqual(meta.calls, [], `${code} never reaches a provider`);
        assert.equal((await claim(d)).error_code, code);
        await reset();
      }

      // 6. Automatic posting is paid: a Free plan or a lapsed Pro plan fails closed.
      for (const options of [{ plan: "free" as const }, { plan: "pro" as const, expires: "2020-01-01T00:00:00Z" }]) {
        d = await seed(options); r = await tick("live");
        assert.equal(r.failed, 1, JSON.stringify(options));
        row = await claim(d);
        assert.deepEqual([row.state, row.error_code, row.image_token_hash], ["error", "plan_required", null]);
        assert.equal(await status(d), "failed");
        await tick("live"); assert.deepEqual(meta.calls, [], "a failed post is not retried");
        await reset();
      }

      // 7. An https-only base is required before a public image link can be made.
      d = await seed(); r = await tick("live", { NEXTAUTH_URL: "http://insecure.example.invalid" });
      assert.equal(submittedOrFailed(r), true);
      assert.equal((await claim(d)).error_code, "media_url_unavailable");
      assert.deepEqual(meta.calls, []);
      await reset();

      // 8. A fresh crash mid-submit leaves a non-Meta claim "unknown"; never resubmit.
      d = await seed({ state: "submitting", provider: null });
      await c.query("UPDATE posting_slot_claims SET updated_at=to_timestamp($2) WHERE draft_id=$1", [d, (clock - STALE_SUBMITTING_MS - 1000) / 1000]);
      r = await tick("live");
      assert.equal(r.unknown, 1);
      assert.deepEqual([(await claim(d)).state, (await claim(d)).error_code], ["unknown", "interrupted"]);
      assert.deepEqual(meta.calls, []);
      await reset();

      // 9. The public route: an unguessable token serves only while a claim is in
      // flight, then expires or is revoked. Every miss is an identical empty 404.
      d = await seed({ state: "submitting" });
      const token = newImageToken();
      assert.match(token, IMAGE_TOKEN_PATTERN);
      await c.query("UPDATE posting_slot_claims SET image_token_hash=$2,image_expires_at=now()+interval '1 hour' WHERE draft_id=$1", [d, hashImageToken(token)]);
      const fetchImage = (name: string) => publicMedia(new NextRequest(`http://localhost/api/public-media/${name}`), { params: Promise.resolve({ name }) });
      const response = await fetchImage(`${token}.png`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
      assert.equal(await resolvePublicImage(token), IMAGE);
      await c.query("UPDATE posting_slot_claims SET image_expires_at=now()-interval '1 second' WHERE draft_id=$1", [d]);
      assert.equal((await fetchImage(`${token}.png`)).status, 404, "an expired link stops working");
      await c.query("UPDATE posting_slot_claims SET image_expires_at=now()+interval '1 hour' WHERE draft_id=$1", [d]);
      for (const state of ["queued", "sent", "error", "missed"]) {
        await c.query("UPDATE posting_slot_claims SET state=$2 WHERE draft_id=$1", [d, state]);
        assert.equal(await resolvePublicImage(token), null, `${state} serves nothing`);
      }
      for (const state of ["submitting", "submitted", "unknown", "drafted"]) {
        await c.query("UPDATE posting_slot_claims SET state=$2 WHERE draft_id=$1", [d, state]);
        assert.equal(await resolvePublicImage(token), IMAGE, state);
      }
      const misses = [`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`, "short", "x".repeat(43), "../../etc/passwd", `${token}%00`, ""];
      for (const m of misses) {
        const res = await fetchImage(`${m}.png`);
        assert.equal(res.status, 404, m);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.equal(await res.text(), "");
      }
      assert.equal((await publicMedia(new NextRequest(`http://localhost/api/public-media/${token}`), { params: Promise.resolve({ name: token }) })).status, 404, "needs the .png suffix");
      await c.query("UPDATE posting_slot_claims SET image_token_hash=NULL WHERE draft_id=$1", [d]);
      assert.equal(await resolvePublicImage(token), null, "revocation removes the link");
      await reset();
    });
  } finally { globalThis.fetch = realFetch; rmSync(root, { recursive: true, force: true }); }
  console.log("shared posting worker gate/recheck/public-image tests passed (fake Meta only)");
}

function submittedOrFailed(result: { submitted: number; failed: number }) { return result.submitted + result.failed === 1; }

main().catch((err) => { console.error(err); process.exitCode = 1; });
