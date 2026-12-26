import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import type { Page } from "playwright-core";
import { databaseFixture } from "../support/db-fixture";
import { webFixture } from "../support/web-fixture";
import { sessionHash } from "../../lib/auth-adapter";

async function waitValue(page: Page, testId: string, expected: string) {
  await page.waitForFunction(([id, value]) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return el?.textContent?.trim() === value;
  }, [testId, expected], { timeout: 15000 });
}

const shortDay = (day: string) => { const [y, m, d] = day.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }); };

async function main() {
  if (process.env.TEST_BROWSER !== "1") { console.log("Results browser test skipped: set TEST_BROWSER=1 and TEST_DATABASE_URL after build"); return; }
  // The web fixture inherits process.env; the metrics card is off unless both flags are set.
  Object.assign(process.env, { GOOGLE_PERFORMANCE_SYNC: "1", GOOGLE_REVIEW_SYNC: "1" });
  await databaseFixture(async c => {
    await c.query("INSERT INTO auth_users(id,email) VALUES('results-browser-owner','results-browser@example.invalid')");
    await c.query("INSERT INTO auth_sessions VALUES($1,'results-browser-owner',now()+interval '1 hour')", [sessionHash("results-browser-session")]);
    await c.query("INSERT INTO owner_plans(owner_id,plan) VALUES('results-browser-owner','pro')");
    const bid = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id,created_at) VALUES('Synthetic results café','UTC','results-browser-owner',now() - interval '3 months') RETURNING id")).rows[0].id);
    const emptyBid = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic empty café','UTC','results-browser-owner') RETURNING id")).rows[0].id);

    // Google's own numbers (#323): one row in this month, one in last month, one
    // older. All dates are relative to now(), so the assertions hold whenever it runs.
    const dayOf = async (expression: string) =>
      (await c.query<{ d: string }>(`SELECT to_char(${expression},'YYYY-MM-DD') AS d`)).rows[0].d;
    const thisDay = await dayOf("date_trunc('month', now())::date");
    const lastDay = await dayOf("(date_trunc('month', now()) - interval '1 month')::date");
    await c.query(
      "INSERT INTO google_connections(business_id,owner_id,location_name,encrypted_refresh_token,status) VALUES($1,'results-browser-owner','accounts/1/locations/1','synthetic-token','active')",
      [bid]
    );
    await c.query(
      `INSERT INTO google_daily_metrics(business_id,day,metric,value) VALUES
         ($1,$2,'views',30), ($1,$2,'calls',2),
         ($1,$3,'views',10), ($1,$4,'websiteClicks',5)`,
      [bid, thisDay, lastDay, await dayOf("(date_trunc('month', now()) - interval '2 months')::date")]
    );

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
    await draft(last1, "(date_trunc('month', now()) - interval '1 month')::timestamp", "shared", "(date_trunc('month', now()) - interval '1 month')::timestamp");
    await draft(last2, "now() - interval '1 month'", "draft");
    // This post went out on the first day of the month, so the chart can mark that
    // Google bar as a day the owner posted without inventing a connection.
    await draft(this1, "date_trunc('month', now())::timestamp", "shared", "date_trunc('month', now())::timestamp");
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

        // This Week keeps one line, not the full card (#330).
        await page.goto(`${base}/approval`);
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(bid));
        const line = page.getByTestId("results-line");
        await line.waitFor();
        assert.match((await line.innerText()).replace(/\s+/g, " "), /This month: 1 posted · 3 new reviews · 30 views on Google/);
        assert.equal(await line.getByRole("link", { name: "See results →" }).count(), 1);
        assert.equal(await page.getByRole("region", { name: "Results" }).count(), 0, "the full card is no longer on This Week");
        assert.equal(await page.getByText(/Skipped posts \(/).count(), 0, "skipped posts live in Schedule → Past");

        await page.goto(`${base}/results`);
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(bid));
        const card = page.getByRole("region", { name: "Results" });
        await card.waitFor();
        assert.equal(await page.getByRole("link", { name: "Results" }).first().getAttribute("aria-current"), "page");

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

        // One chart, four metric tabs, each showing its own period total.
        const tabs = card.getByRole("tablist", { name: "Google metrics" });
        const views = tabs.getByRole("tab", { name: /Profile views/ });
        const clicks = tabs.getByRole("tab", { name: /Website clicks/ });
        const directions = tabs.getByRole("tab", { name: /Directions/ });
        const calls = tabs.getByRole("tab", { name: /Calls/ });
        assert.equal(await views.getAttribute("aria-selected"), "true", "Profile views is the default metric");
        await waitValue(page, "results-google-views", "30");
        await waitValue(page, "results-google-calls", "2");
        await waitValue(page, "results-google-website-clicks", "0");
        await waitValue(page, "results-google-directions", "0");
        assert.equal(await page.getByRole("img", { name: /Profile views by day: 30 profile views/ }).count(), 1, "the chart has a text alternative");
        assert.equal(await page.getByTestId("results-posted-day").getAttribute("data-day"), thisDay, "the day a post went out is marked");
        assert.equal(await card.getByText("Days you posted").count(), 1, "the dot has a legend");
        assert.equal((await page.getByTestId("results-google-note").textContent())?.trim(),
          `Google reports these a day or two late (latest: ${shortDay(thisDay)})`);

        await calls.click();
        assert.equal(await calls.getAttribute("aria-selected"), "true");
        assert.equal(await views.getAttribute("aria-selected"), "false");
        assert.equal(await page.getByRole("img", { name: /Calls by day: 2 calls/ }).count(), 1, "the selected tab drives the chart");
        await clicks.click();
        assert.equal(await page.getByRole("img", { name: /Website clicks by day: 0 website clicks/ }).count(), 1);
        await directions.click();
        assert.equal(await page.getByRole("img", { name: /Directions by day: 0 directions/ }).count(), 1);

        const lastResponse = page.waitForResponse(r => r.url().includes("/api/results?") && r.url().includes("period=last_month"));
        await lastMonth.click();
        assert.equal((await lastResponse).status(), 200);
        assert.equal(await lastMonth.getAttribute("aria-pressed"), "true");
        await waitValue(page, "results-posts-made", "2");
        await waitValue(page, "results-posts-posted", "1");
        await waitValue(page, "results-reviews-new", "2");
        assert.equal((await page.getByTestId("results-rating").textContent())?.trim(), "Rating 4.0 → 4.2", "last month has its own trend");
        await waitValue(page, "results-google-views", "10");
        assert.equal(await page.getByRole("img", { name: /Directions by day: 0 directions/ }).count(), 1, "the metric switch survives a period change");
        assert.equal((await page.getByTestId("results-google-note").textContent())?.trim(),
          `Google reports these a day or two late (latest: ${shortDay(lastDay)})`);

        const allResponse = page.waitForResponse(r => r.url().includes("/api/results?") && r.url().includes("period=all_time"));
        await allTime.click();
        assert.equal((await allResponse).status(), 200);
        await waitValue(page, "results-posts-made", "5");
        await waitValue(page, "results-posts-posted", "2");
        await waitValue(page, "results-reviews-new", "8");
        assert.equal((await page.getByTestId("results-rating").textContent())?.trim(), "Rating 4.5", "no trend before the business existed");
        await waitValue(page, "results-google-views", "40");
        await waitValue(page, "results-google-website-clicks", "5");
        assert.equal(await page.getByTestId("results-posted-day").count(), 2, "one dot per day that had both a bar and a post");

        // A business with no data has only the plain empty state and the invitation.
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(emptyBid));
        await card.getByText("Your results will show up here once you post").waitFor();
        assert.equal(await page.getByTestId("results-posts-made").count(), 0, "no invented numbers in the empty state");
        assert.equal(await page.getByTestId("results-google").count(), 0, "no Google chart without a connection");
        await page.getByTestId("results-google-invite").getByRole("link", { name: "Connect your Google Business Profile" }).waitFor();

        // Phone width: no horizontal overflow, tappable tabs, a readable chart.
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole("combobox", { name: "Business" }).selectOption(String(bid));
        await thisMonth.click(); // the period choice survives a business switch
        await waitValue(page, "results-posts-made", "3");
        const layout = await card.evaluate(el => {
          const metrics = el.querySelector<HTMLElement>(".pl-results-metrics");
          return {
            columns: metrics ? getComputedStyle(metrics).gridTemplateColumns.split(/\s+/).length : 0,
            tabHeight: el.querySelector<HTMLElement>("[role=tab]")?.getBoundingClientRect().height ?? 0,
            height: el.getBoundingClientRect().height
          };
        });
        assert.equal(layout.columns, 2, "the four metric tabs stay readable on a phone");
        assert.ok(layout.tabHeight >= 44, `metric tab is too small: ${layout.tabHeight}px`);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no horizontal page overflow");
        assert.equal(await page.locator(".pl-tabbar a[aria-current='page']").innerText(), "Results", "Results is the active phone tab");
        if (process.env.BROWSER_EVIDENCE_PATH) await page.screenshot({ path: process.env.BROWSER_EVIDENCE_PATH, fullPage: true });
        assert.deepEqual(errors, []);
        await context.close();
      } finally { await browser.close(); }
    });
  });
  console.log("Chromium Results page, period/metric switches, chart and phone layout passed");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
