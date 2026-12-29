import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { databaseFixture } from "../support/db-fixture";
import { webFixture } from "../support/web-fixture";
import { sessionHash } from "../../lib/auth-adapter";
import { connect } from "../../lib/integrations/googleReviews";

// "Post to Google" on an approved card (#312), in the production build. The click only
// queues; no worker runs here, so nothing can reach Google.
async function main() {
  if (process.env.TEST_BROWSER !== "1") { console.log("Browser smoke skipped: set TEST_BROWSER=1 and TEST_DATABASE_URL after build"); return; }
  const root = mkdtempSync(join(tmpdir(), "google-post-ui-"));
  Object.assign(process.env, {
    MEDIA_ROOT: root, POSTING_MODE: "draft", GOOGLE_REVIEW_SYNC: "1",
    GOOGLE_CLIENT_ID: "synthetic", GOOGLE_CLIENT_SECRET: "synthetic", GOOGLE_TOKEN_KEY: randomBytes(32).toString("base64")
  });
  try {
    await databaseFixture(async (c) => {
      await c.query("INSERT INTO auth_users(id,email) VALUES('g-owner','g@example.invalid')");
      await c.query("INSERT INTO owner_plans(owner_id,plan,source) VALUES('g-owner','pro','manual')");
      await c.query("INSERT INTO auth_sessions VALUES($1,'g-owner',now()+interval '1 hour')", [sessionHash("g-session")]);
      const bid = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic Google café','UTC','g-owner') RETURNING id")).rows[0].id);
      await connect("g-owner", bid, "accounts/1/locations/2", "synthetic-refresh", "Synthetic Google café");
      writeFileSync(join(root, "preview.png"), await sharp({ create: { width: 1080, height: 1080, channels: 3, background: "#1f2937" } }).png().toBuffer());
      await c.query("INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status) VALUES($1,'Synthetic quote','Synthetic caption','/api/media/preview.png','approved')", [bid]);
      await webFixture(async (base) => {
        const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH === "playwright" ? undefined : process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
        try {
          const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
          await context.addCookies([{ name: "next-auth.session-token", value: "g-session", url: base }]);
          const page = await context.newPage(); const errors: string[] = []; page.on("pageerror", (e) => errors.push(e.message));
          await page.goto(`${base}/approval`);
          await page.getByRole("button", { name: "Post to Google" }).click();
          await page.getByText("Sending to Google…").waitFor();
          assert.equal(await page.getByRole("button", { name: "Post to Google" }).count(), 0, "no second send");
          assert.equal((await c.query("SELECT state FROM google_posts")).rows[0].state, "queued");
          assert.equal(await page.getByRole("region", { name: /^Ready to post · 1$/ }).count(), 1, "the card stays for other sharing");
          // Shared elsewhere, the card moves to Past; an unproven Google post can still be settled there.
          await c.query("UPDATE google_posts SET state='unknown'");
          await c.query("UPDATE draft_posts SET status='shared',shared_at=now()");
          await page.goto(`${base}/schedule?view=past`);
          await page.getByText("We’re not sure Google got this").waitFor();
          await page.getByRole("button", { name: "It’s on Google" }).click();
          await page.getByText("Posted to Google").waitFor();
          assert.equal((await c.query("SELECT state FROM google_posts")).rows[0].state, "live");
          await page.goto(`${base}/approval`);
          await c.query("UPDATE google_posts SET state='queued'");
          await c.query("UPDATE draft_posts SET status='approved',shared_at=NULL");
          await page.getByText("Sending to Google…").waitFor();
          if (process.env.SCREENSHOT) await page.getByRole("article").screenshot({ path: process.env.SCREENSHOT });
          assert.deepEqual(errors, []);
        } finally { await browser.close(); }
      });
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

main().then(() => console.log("google post browser test passed"));
