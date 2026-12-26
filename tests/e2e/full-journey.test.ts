import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { setOwnerPlan } from "../../lib/services/entitlements";
import { TEST_HOST, appStack } from "../support/app-stack";
import { databaseFixture } from "../support/db-fixture";
import { SYNTHETIC_META, fetchPublicly, outsideServices } from "../support/outside-services";

// The whole path a customer takes, with the real web app, worker, Postgres and Redis (#345):
// sign up, onboard, import reviews, get drafts from the worker, approve, connect Facebook,
// line a post up, and see it published. Only the outside services are stand-ins.
const EMAIL = "journey@example.invalid";
const CSV = `rating,text,reviewed_at
5,A wonderful synthetic experience with welcoming friendly staff,2026-10-01
5,A second synthetic review praises the thoughtful welcoming staff,2026-10-02
4,A third synthetic review praises friendly service and delicious food,2026-10-03`;

async function eventually<T>(what: string, check: () => Promise<T | null | undefined | false>, seconds = 60): Promise<T> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(250)) {
    const value = await check();
    if (value) return value;
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function main() {
  const redisUrl = process.env.TEST_REDIS_URL;
  if (!redisUrl) throw new Error("Set TEST_REDIS_URL");
  const outside = await outsideServices();
  let finished = false;
  try {
    await databaseFixture(async c => {
      const settings = (base: string) => ({
        NEXTAUTH_SECRET: "synthetic-local-test-secret-not-live",
        CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        OPENAI_API_KEY: "synthetic-openai-key", RESEND_API_KEY: "synthetic-resend-key", EMAIL_FROM: "PraiseLoop <hello@example.invalid>",
        META_APP_ID: SYNTHETIC_META.appId, META_APP_SECRET: SYNTHETIC_META.appSecret, META_REDIRECT_URI: `${base}/api/meta/callback`,
        POSTING_MODE: "live", DRAFT_PIPELINE_INTERVAL_MS: "5000"
      });
      await appStack({ databaseUrl: process.env.DATABASE_URL!, redisUrl, outsideUrl: outside.url, settings }, async base => {
        const browser = await chromium.launch({
          executablePath: process.env.CHROMIUM_PATH === "playwright" ? undefined : process.env.CHROMIUM_PATH ?? "/usr/bin/chromium",
          args: ["--no-sandbox", `--host-resolver-rules=MAP ${TEST_HOST} 127.0.0.1`]
        });
        try {
          const context = await browser.newContext({ ignoreHTTPSErrors: true });
          const page = await context.newPage();
          const pageErrors: string[] = [];
          page.on("pageerror", error => pageErrors.push(error.message));

          // Sign up with an emailed code.
          await page.goto(base);
          await page.getByRole("button", { name: "Email me a sign-in code" }).click();
          await page.getByLabel("Email address").fill(EMAIL);
          await page.getByRole("button", { name: "Send code" }).click();
          const email = await eventually("the sign-in email", async () => outside.emails.find(m => m.to === EMAIL && /\d{6}/.test(m.text)));
          await page.getByLabel("6-digit code").fill(email.text.match(/\b\d{6}\b/)![0]);
          await page.getByRole("button", { name: "Sign in", exact: true }).click();
          await page.waitForURL(/\/(approval|onboarding)/);
          const owner = (await c.query("SELECT id FROM auth_users WHERE email=$1", [EMAIL])).rows[0].id as string;
          // Buying a plan has its own tests; automatic posting needs a paid one.
          await setOwnerPlan(owner, "pro", { reason: "e2e" });

          // Set up the business and import reviews.
          await page.goto(`${base}/onboarding`);
          await page.getByLabel("Business name", { exact: true }).fill("Synthetic journey café");
          await page.getByLabel("Time zone").selectOption("America/Toronto");
          await page.getByRole("button", { name: "Continue", exact: true }).click();
          await page.getByLabel("Review CSV").setInputFiles({ name: "synthetic.csv", mimeType: "text/csv", buffer: Buffer.from(CSV) });
          await page.getByRole("button", { name: "Import reviews", exact: true }).click();
          await page.getByText(/3 imported/).waitFor();

          // The worker picks the jobs up from Redis and writes the drafts.
          await page.getByRole("button", { name: "Make my first 3 posts" }).click();
          await page.getByRole("heading", { name: "Your first 3 posts are ready" }).waitFor({ timeout: 60_000 });

          // Approve one. Nothing may go out because of that alone.
          await page.goto(`${base}/approval`);
          await page.getByRole("button", { name: "Approve", exact: true }).first().click();
          const draft = await eventually("the approval", async () =>
            (await c.query("SELECT id,caption_text FROM draft_posts WHERE status='approved'")).rows[0] as { id: string; caption_text: string } | undefined);
          assert.match(draft.caption_text, /^Synthetic \w+ caption \d+\.$/, "the caption came from the AI stand-in");

          // Connect Facebook. The dialog itself is Meta's, so the browser gets a stand-in page.
          await context.route("https://www.facebook.com/**", route => {
            const dialog = new URL(route.request().url()).searchParams;
            const back = new URL(dialog.get("redirect_uri")!);
            back.search = new URLSearchParams({ code: SYNTHETIC_META.code, state: dialog.get("state")! }).toString();
            return route.fulfill({ contentType: "text/html", body: `<a href="${back.href.replaceAll("&", "&amp;")}">Allow PraiseLoop</a>` });
          });
          await page.goto(`${base}/connections`);
          await page.getByRole("button", { name: "Connect Instagram or Facebook" }).click();
          await page.getByRole("link", { name: "Allow PraiseLoop" }).click();
          await page.getByRole("heading", { name: "Posting targets" }).waitFor();
          const metaPage = (await c.query("SELECT id,encrypted_page_token FROM meta_pages WHERE page_id=$1", [SYNTHETIC_META.pageId])).rows[0];
          assert.ok(!metaPage.encrypted_page_token.includes(SYNTHETIC_META.pageToken), "the Page token is stored encrypted");
          await page.getByLabel("Synthetic journey café").selectOption(`${metaPage.id}:facebook`);
          await page.getByText("Posting target saved.").waitFor();

          // Line it up. It waits for its time.
          await page.goto(`${base}/schedule`);
          await page.getByLabel(new RegExp(`Approved #${draft.id}:`)).check();
          await page.getByRole("button", { name: "Confirm selected posting slots" }).click();
          await page.getByText(/Post #\d+: lined up for /).waitFor();
          await sleep(6000); // longer than one worker tick
          assert.equal(outside.posts.length, 0, "nothing is sent before its time");

          // Its time comes. The slot is days away, so move it rather than wait.
          await c.query("UPDATE posting_slot_claims SET instant=now() WHERE draft_id=$1 AND state='queued'", [draft.id]);
          const claim = await eventually("the worker to finish the post", async () =>
            (await c.query("SELECT state,error_code,external_id FROM posting_slot_claims WHERE draft_id=$1 AND state NOT IN ('queued','submitting')", [draft.id])).rows[0]);
          assert.deepEqual([claim.state, claim.error_code], ["sent", null]);

          // Meta got it once, with the approved caption and an image it could download.
          assert.equal(outside.posts.length, 1);
          const [post] = outside.posts;
          assert.equal(claim.external_id, post.postId);
          assert.equal(post.caption, draft.caption_text);
          assert.deepEqual(post.image, { format: "jpeg", width: 1080, height: 1080 });
          assert.equal((await fetchPublicly(post.imageUrl)).status, 404, "the public image link closes after publishing");

          // The owner sees it as posted, with a link.
          await page.goto(`${base}/schedule`);
          const links = page.getByRole("link", { name: "See the post" });
          await links.first().waitFor();
          for (const link of await links.all()) assert.equal(await link.getAttribute("href"), `https://www.facebook.com/${post.postId}`);

          await sleep(6000);
          assert.equal(outside.posts.length, 1, "a later worker tick does not post it again");
          assert.deepEqual(outside.unexpected, [], "no other outside call was made");
          assert.deepEqual(pageErrors, []);
          finished = true;
        } finally { await browser.close(); }
      });
    });
    assert.ok(finished, "the journey ran (is TEST_DATABASE_URL set?)");
    console.log("Full journey passed: sign-up to a published post, web and worker together");
  } finally { await outside.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
