import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { databaseFixture } from "./db-fixture";
import { webFixture } from "./web-fixture";
import { sessionHash } from "../lib/auth-adapter";

async function waitValue(page: Page, testId: string, expected: string) {
  await page.waitForFunction(([id, value]) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return el?.textContent?.trim() === value;
  }, [testId, expected], { timeout: 15000 });
}

async function main() {
  if (process.env.TEST_BROWSER !== "1") { console.log("Results browser test skipped: set TEST_BROWSER=1 and TEST_DATABASE_URL after build"); return; }
  await databaseFixture(async c => {
    await c.query("INSERT INTO auth_users(id,email) VALUES('results-browser-owner','results-browser@example.invalid')");
    await c.query("INSERT INTO auth_sessions VALUES($1,'results-browser-owner',now()+interval '1 hour')", [sessionHash("results-browser-session")]);
    const bid = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id,created_at) VALUES('Synthetic results café','UTC','results-browser-owner',now() - interval '3 months') RETURNING id")).rows[0].id);
    const emptyBid = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic empty café','UTC','results-browser-owner') RETURNING id")).rows[0].id);

    // All data is relative to now(), so the counts hold whenever the test runs.
    const review = async (id: string, rating: number, at: string) =>
      Number((await c.query(`INSERT INTO reviews(business_id,source,source_review_id,rating,text,reviewed_at) VALUES($1,'manual',$2,$3,'Synthetic review text',${at}) RETURNING id`, [bid, id, rating])).rows[0].id);
    const prior = [await review("prior-1", 4, "now() - interval '2 months'"), await review("prior-2", 4, "now() - interval '2 months'"), await review("prior-3", 4, "now() - interval '2 months'")];
    const last1 = await review("last-1", 5, "now() - interval '1 month'");
    const last2 = await review("last-2", 4, "now() - interval '1 month'");
    const this1 = await review("this-1", 5, "now()");
    const this2 = await review("this-2", 5, "now()");
    const this3 = await review("this-3", 5, "now()");
    assert.equal(prior.length, 3);

    const draft = async (reviewId: number, at: string, status: string, sharedAt: string | null = null) =>
      Number((await c.query(`INSERT INTO draft_posts(business_id,review_id,quote_text,caption_text,status,created_at,shared_at) VALUES($1,$2,'Synthetic quote','Synthetic caption',$3,${at},${sharedAt ?? "NULL"}) RETURNING id`, [bid, reviewId, status])).rows[0].id);
    await draft(last1, "now() - interval '1 month'", "shared", "now() - interval '1 month'");
    await draft(last2, "now() - interval '1 month'", "draft");
    await draft(this1, "now()", "shared", "now()");
    const approved = await draft(this2, "now()", "draft");
    await draft(this3, "now()", "draft");
    await c.query(`INSERT INTO draft_events(draft_id,actor_id,action,reason,from_status,to_status,at) VALUES($1,'results-browser-owner','status','synthetic','draft','approved',now())`, [approved]);

    await webFixture(async base => {
      const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH === "playwright" ? undefined : process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
      try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        await context.addCookies([{ name: "next-auth.session-token", value: "results-browser-session", url: base }]);
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto(`${base}/approval`);
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(bid));

        const card = page.getByRole("region", { name: "Results" });
        await card.waitFor();
        const periods = card.getByRole("group", { name: "Results period" });
        const thisMonth = periods.getByRole("button", { name: "This month", exact: true });
        const lastMonth = periods.getByRole("button", { name: "Last month", exact: true });
        const allTime = periods.getByRole("button", { name: "All time", exact: true });
        assert.equal(await thisMonth.getAttribute("aria-pressed"), "true", "this month is the default");

        await waitValue(page, "results-posts-made", "3");
        await waitValue(page, "results-posts-approved", "1");
        await waitValue(page, "results-posts-posted", "1");
        await waitValue(page, "results-reviews-new", "3");
        assert.equal((await page.getByTestId("results-rating").textContent())?.trim(), "Rating 4.2 → 4.5", "trend shows when both sides have three reviews");
        assert.match((await page.getByTestId("results-turned-into-posts").textContent()) ?? "", /^1 review became a post$/);

        const lastResponse = page.waitForResponse(r => r.url().includes("/api/results?") && r.url().includes("period=last_month"));
        await lastMonth.click();
        assert.equal((await lastResponse).status(), 200);
        assert.equal(await lastMonth.getAttribute("aria-pressed"), "true");
        await waitValue(page, "results-posts-made", "2");
        await waitValue(page, "results-posts-posted", "1");
        await waitValue(page, "results-reviews-new", "2");
        assert.equal((await page.getByTestId("results-rating").textContent())?.trim(), "Rating 4.0 → 4.2", "last month has its own trend");

        const allResponse = page.waitForResponse(r => r.url().includes("/api/results?") && r.url().includes("period=all_time"));
        await allTime.click();
        assert.equal((await allResponse).status(), 200);
        await waitValue(page, "results-posts-made", "5");
        await waitValue(page, "results-posts-posted", "2");
        await waitValue(page, "results-reviews-new", "8");
        assert.equal((await page.getByTestId("results-rating").textContent())?.trim(), "Rating 4.5", "no trend before the business existed");

        // A business with no data has only the plain empty state.
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(emptyBid));
        await card.getByText("Your results will show up here once you post").waitFor();
        assert.equal(await page.getByTestId("results-posts-made").count(), 0, "no invented numbers in the empty state");

        // Phone width: two columns, a short card above the sections, no overflow.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(bid));
        await thisMonth.click(); // the period choice survives a business switch
        await waitValue(page, "results-posts-made", "3");
        const layout = await card.evaluate(el => {
          const grid = el.querySelector<HTMLElement>(".pl-results-grid");
          return {
            columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(/\s+/).length : 0,
            height: el.getBoundingClientRect().height
          };
        });
        assert.equal(layout.columns, 2, "stats wrap to two columns on a phone");
        assert.ok(layout.height < 280, `results card is too tall on a phone: ${layout.height}px`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no horizontal page overflow");
        const cardBox = await card.boundingBox();
        const sectionBox = await page.locator(".pl-sections section").first().boundingBox();
        assert.ok(cardBox && sectionBox && cardBox.y < sectionBox.y, "the card sits above the This Week sections");
        assert.deepEqual(errors, [], "no page errors");
        if (process.env.BROWSER_EVIDENCE_PATH) await page.screenshot({ path: process.env.BROWSER_EVIDENCE_PATH, fullPage: true });
        await context.close();
      } finally { await browser.close(); }
    });
  });
  console.log("Chromium results card, period switch, empty state and phone layout passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
