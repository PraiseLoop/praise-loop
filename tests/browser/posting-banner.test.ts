import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { chromium } from "playwright-core";
import { databaseFixture } from "../support/db-fixture";
import { webFixture } from "../support/web-fixture";
import { sessionHash } from "../../lib/auth-adapter";

// The posting banner on the Approval and Schedule pages follows the real connection (#205).
// Since the 2026-11-27 provider removal it is Meta-only and fails closed to a
// "not available" note when the app is unconfigured.
async function main() {
  if (process.env.TEST_BROWSER !== "1") { console.log("Posting banner browser test skipped: build and set TEST_BROWSER/TEST_DATABASE_URL"); return; }
  await databaseFixture(async (c) => {
    await c.query("INSERT INTO auth_users(id,email) VALUES('banner-owner','banner-owner@example.invalid')");
    await c.query("INSERT INTO owner_plans(owner_id,plan,source) VALUES('banner-owner','pro','manual')");
    await c.query("INSERT INTO auth_sessions VALUES($1,'banner-owner',now()+interval '1 hour')", [sessionHash("banner-session")]);
    const business = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic banner','UTC','banner-owner') RETURNING id")).rows[0].id);
    const launch = () => chromium.launch({ executablePath: process.env.CHROMIUM_PATH === "playwright" ? undefined : process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", args: ["--no-sandbox"] });
    const open = async (base: string, path: string) => {
      const browser = await launch();
      const context = await browser.newContext(); await context.addCookies([{ name: "next-auth.session-token", value: "banner-session", url: base }]);
      const page = await context.newPage(); const errors: string[] = []; page.on("pageerror", e => errors.push(String(e)));
      await page.goto(`${base}${path}`);
      return { browser, page, errors };
    };
    const configure = () => {
      process.env.META_APP_ID = "synthetic-app";
      process.env.META_APP_SECRET = "synthetic-secret";
      process.env.META_REDIRECT_URI = "https://app.example.invalid/api/meta/callback";
      process.env.NEXTAUTH_URL = "https://app.example.invalid";
      process.env.CREDENTIAL_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    };

    // Gate off (the default): the owner can't change it, so the banner explains how to
    // post today (share sheet or desktop save + copy) and offers nothing to click.
    delete process.env.POSTING_MODE;
    await webFixture(async (base) => {
      const { browser, page, errors } = await open(base, "/approval");
      try {
        await page.getByText("Automatic posting isn’t available yet.").waitFor();
        await page.getByText(/saves the image and copies the caption/).waitFor();
        assert.equal(await page.getByText(/switched off/i).count(), 0);
        assert.equal(await page.locator(".pl-banner a").count(), 0);
        await page.getByTestId("results-line").waitFor();
        assert.equal(await page.getByRole("region", { name: "Results" }).count(), 0, "the Results card is on its own page (#330)");
        await page.goto(`${base}/schedule`);
        assert.equal(await page.getByRole("tab", { name: "Upcoming" }).getAttribute("aria-selected"), "true");
        await page.getByText("Automatic posting isn’t available yet.").waitFor();
        assert.equal(await page.getByText(/coming soon/i).count(), 0, "the old placeholder is gone");
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    });

    // Draft mode, Meta unconfigured: no connection is offered and the share sheet is named.
    process.env.POSTING_MODE = "draft";
    await webFixture(async (base) => {
      const { browser, page, errors } = await open(base, "/schedule");
      try {
        await page.getByText("Automatic posting isn’t available yet.").waitFor();
        await page.getByText(/share sheet/).waitFor();
        assert.equal(await page.locator(".pl-banner a").count(), 0, "nothing to connect without a Meta app");
        assert.deepEqual(errors, []);
      } finally { await browser.close(); }
    });

    // Draft mode, Meta configured: follow the real state to "ready".
    configure();
    try {
      await webFixture(async (base) => {
        const { browser, page, errors } = await open(base, "/schedule");
        try {
          await page.getByText("Posting isn’t connected yet.").waitFor();
          await page.getByRole("link", { name: "Connect Instagram or Facebook" }).click();
          await page.waitForURL(`${base}/connections`);

          const conn = Number((await c.query("INSERT INTO meta_connections(owner_id,status) VALUES('banner-owner','active') RETURNING id")).rows[0].id);
          await page.goto(`${base}/approval`);
          await page.getByText("Choose where this business posts.").waitFor();

          const pageId = Number((await c.query("INSERT INTO meta_pages(connection_id,page_id,name,encrypted_page_token,instagram_business_account_id,tasks,status) VALUES($1,'page-one','Synthetic Co','encrypted','ig-one',ARRAY['CREATE_CONTENT'],'active') RETURNING id", [conn])).rows[0].id);
          await c.query("INSERT INTO business_meta_targets(business_id,meta_page_id,target) VALUES($1,$2,'instagram')", [business, pageId]);
          await page.reload();
          await page.getByText("Test mode: nothing is published.").waitFor();
          assert.match(await page.locator(".pl-banner").innerText(), /Synthetic Co/);
          assert.equal(await page.getByText("Posting isn’t connected yet.").count(), 0);

          await c.query("UPDATE meta_pages SET status='needs_reconnect' WHERE id=$1", [pageId]);
          await page.goto(`${base}/schedule`);
          await page.getByText("Instagram or Facebook needs to be reconnected.").waitFor();
          assert.deepEqual(errors, []);
        } finally { await browser.close(); }
      });
    } finally { delete process.env.POSTING_MODE; }
  });
  console.log("Chromium posting banner flow passed");
}
void main();
