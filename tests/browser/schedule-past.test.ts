import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { chromium } from "playwright-core";
import { databaseFixture } from "../support/db-fixture";
import { webFixture } from "../support/web-fixture";
import { sessionHash } from "../../lib/auth-adapter";

// The Past view inside Schedule (#330): linkable with ?view=past, newest first,
// with thumbnails, quotes, dates, status badges and the existing Bring it back
// mutation on skipped rows. No separate History tab. Synthetic data only.
async function main() {
  if (process.env.TEST_BROWSER !== "1") { console.log("Schedule Past browser test skipped: build and set TEST_BROWSER/TEST_DATABASE_URL"); return; }
  const root = mkdtempSync(join(tmpdir(), "schedule-past-browser-"));
  process.env.MEDIA_ROOT = root;
  try {
    writeFileSync(join(root, "fixture.png"), await sharp({ create: { width: 1080, height: 1080, channels: 3, background: "#123456" } }).png().toBuffer());
    await databaseFixture(async c => {
      await c.query("INSERT INTO auth_users(id,email) VALUES('past-owner','past-owner@example.invalid')");
      await c.query("INSERT INTO owner_plans(owner_id,plan,source) VALUES('past-owner','pro','manual')");
      await c.query("INSERT INTO auth_sessions VALUES($1,'past-owner',now()+interval '1 hour')", [sessionHash("past-session")]);
      const bid = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic past café','UTC','past-owner') RETURNING id")).rows[0].id);

      // Dates are fixed SQL expressions; only synthetic literals reach this helper.
      const draft = async (quote: string, status: string, at: string, sharedAt: string | null = null) =>
        Number((await c.query(
          `INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status,shared_at,created_at)
           VALUES($1,$2,'Synthetic caption','/api/media/fixture.png',$3,${sharedAt ?? "NULL"},${at}) RETURNING id`,
          [bid, quote, status]
        )).rows[0].id);
      const older = await draft("Synthetic older posted quote", "shared", "now() - interval '3 days'", "now() - interval '3 days'");
      const newer = await draft("Synthetic newest posted quote", "shared", "now() - interval '1 day'", "now() - interval '1 day'");
      const skipped = await draft("Synthetic skipped quote", "archived", "now() - interval '4 days'");
      await draft("Synthetic approved quote", "approved", "now()");

      await webFixture(async base => {
        const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH === "playwright" ? undefined : process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
        try {
          const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
          await context.addCookies([{ name: "next-auth.session-token", value: "past-session", url: base }]);
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", error => errors.push(error.message));

          await page.goto(`${base}/schedule`);
          const tabs = page.getByRole("tablist", { name: "Schedule view" });
          const upcoming = tabs.getByRole("tab", { name: "Upcoming" });
          const past = tabs.getByRole("tab", { name: "Past" });
          await upcoming.waitFor();
          assert.equal(await upcoming.getAttribute("aria-selected"), "true", "Upcoming is the default");
          assert.equal(await past.getAttribute("aria-selected"), "false");
          assert.equal(await page.getByRole("heading", { name: "When to post" }).count(), 1, "Upcoming keeps today's Schedule content");
          assert.equal(await page.getByRole("region", { name: /^Past posts/ }).count(), 0);
          assert.equal(await page.getByRole("link", { name: "History", exact: true }).count(), 0, "there is no separate History tab");

          await past.click();
          await page.waitForURL(url => url.searchParams.get("view") === "past");
          assert.equal(await past.getAttribute("aria-selected"), "true");
          const section = page.getByRole("region", { name: /^Past posts · 3$/ });
          await section.waitFor();
          const rows = section.locator(".pl-past-row");
          assert.equal(await rows.count(), 3, "only posted and skipped drafts are in Past");
          assert.match(await rows.nth(0).innerText(), /Synthetic newest posted quote/, "newest first");
          assert.match(await rows.nth(1).innerText(), /Synthetic older posted quote/);
          assert.match(await rows.nth(2).innerText(), /Synthetic skipped quote/);
          assert.equal(await rows.nth(0).locator("img.pl-past-thumb").count(), 1, "each row has a thumbnail");
          assert.equal(await rows.nth(0).getByText("Posted", { exact: true }).count(), 1, "posted rows have a status badge");
          assert.equal(await rows.nth(0).getByText(/[A-Z][a-z]{2} \d+, \d{4}/).count(), 1, "each row has a date");
          assert.equal(await rows.nth(2).getByText("Skipped", { exact: true }).count(), 1);
          assert.equal(await rows.nth(2).getByRole("button", { name: "Bring it back" }).count(), 1);
          assert.equal(await rows.nth(0).getByRole("button", { name: "Bring it back" }).count(), 0, "posted rows keep no restore action");

          const restored = page.waitForResponse(r => r.url().endsWith("/api/drafts/status") && r.request().method() === "POST");
          await rows.nth(2).getByRole("button", { name: "Bring it back" }).click();
          assert.equal((await restored).status(), 200);
          await page.getByText("Back in your approval queue").waitFor();
          await page.waitForFunction(() => document.querySelectorAll(".pl-past-row").length === 2);
          assert.equal((await c.query("SELECT status FROM draft_posts WHERE id=$1", [skipped])).rows[0].status, "draft", "the existing lifecycle route moved it back");
          assert.equal((await c.query("SELECT status FROM draft_posts WHERE id=$1", [newer])).rows[0].status, "shared");
          assert.equal((await c.query("SELECT status FROM draft_posts WHERE id=$1", [older])).rows[0].status, "shared");

          // The URL is linkable and Back returns to Upcoming.
          const linked = await context.newPage();
          await linked.goto(`${base}/schedule?view=past`);
          await linked.getByRole("tab", { name: "Past" }).waitFor();
          assert.equal(await linked.getByRole("tab", { name: "Past" }).getAttribute("aria-selected"), "true");
          await linked.close();
          await page.goBack();
          await page.waitForFunction(() => document.querySelector<HTMLElement>("[role=tab][aria-selected=true]")?.textContent?.trim() === "Upcoming");

          // Phone width: the switch fits, the bars never cover it, and rows wrap.
          await page.setViewportSize({ width: 390, height: 844 });
          await past.click();
          await page.getByRole("region", { name: /^Past posts · 2$/ }).waitFor();
          const layout = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth,
            tabHeight: document.querySelector<HTMLElement>("[role=tab]")?.getBoundingClientRect().height ?? 0,
            paddingBottom: parseFloat(getComputedStyle(document.querySelector<HTMLElement>(".pl-main")!).paddingBottom),
            barHeight: document.querySelector<HTMLElement>(".pl-tabbar")!.getBoundingClientRect().height
          }));
          assert.ok(layout.scrollWidth <= layout.innerWidth, "Past fits a 390px phone");
          assert.ok(layout.tabHeight >= 44, "the view switch has 44px tap targets");
          assert.ok(layout.paddingBottom >= layout.barHeight, "the tab bar never covers the rows");
          assert.deepEqual(errors, []);
          await context.close();
        } finally { await browser.close(); }
      });
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
  console.log("Chromium Schedule Past view, linkable URL, restore action and phone layout passed");
}
void main();
