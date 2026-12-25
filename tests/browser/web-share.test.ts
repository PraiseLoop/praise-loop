import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { databaseFixture } from "../support/db-fixture";
import { webFixture } from "../support/web-fixture";
import { sessionHash } from "../../lib/auth-adapter";
import { SHARED_HINT } from "../../lib/posting/webShare";

// Posting an approved draft from the web approval queue (#274). The phone flow
// falls back to Download image + Copy caption + Mark as posted when the browser
// cannot share files. On a computer (#311) the card skips the system share
// sheet even when files can be shared: its one button saves the image, copies
// the caption and goes to "Did you post it?". No share sheet is ever called.
async function main() {
  if (process.env.TEST_BROWSER !== "1") { console.log("Web share browser test skipped: build and set TEST_BROWSER/TEST_DATABASE_URL"); return; }
  const root = mkdtempSync(join(tmpdir(), "web-share-")); process.env.MEDIA_ROOT = root;
  try {
    await databaseFixture(async (c) => {
      await c.query("INSERT INTO auth_users(id,email) VALUES('share-owner','share@example.invalid')");
      await c.query("INSERT INTO owner_plans(owner_id,plan,source) VALUES('share-owner','pro','manual')");
      await c.query("INSERT INTO auth_sessions VALUES($1,'share-owner',now()+interval '1 hour')", [sessionHash("share-session")]);
      const bid = (await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic share café','UTC','share-owner') RETURNING id")).rows[0].id;
      writeFileSync(join(root, "preview.png"), await sharp({ create: { width: 1080, height: 1080, channels: 3, background: "#0E5A48" } }).png().toBuffer());
      const insert = async (caption: string, quote: string) => String((await c.query(
        "INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status) VALUES($1,$2,$3,'/api/media/preview.png','approved') RETURNING id",
        [bid, quote, caption]
      )).rows[0].id);
      const fallbackDraft = await insert("Synthetic fallback caption", "Synthetic fallback quote");
      const desktopDraft = await insert("Synthetic desktop caption", "Synthetic desktop quote");

      await webFixture(async (base) => {
        const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH === "playwright" ? undefined : process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
        try {
          // Phone-like browser: no file sharing, but a coarse pointer and touch
          // points, so the card keeps the #274 fallback rather than desktop.
          const fallbackContext = await browser.newContext({ acceptDownloads: true, viewport: { width: 390, height: 844 }, hasTouch: true });
          await fallbackContext.addCookies([{ name: "next-auth.session-token", value: "share-session", url: base }]);
          await fallbackContext.grantPermissions(["clipboard-write"], { origin: base });
          await fallbackContext.addInitScript(() => {
            Object.defineProperty(navigator, "canShare", { configurable: true, value: () => false });
            Object.defineProperty(navigator, "share", { configurable: true, value: () => Promise.reject(new Error("share sheet must not open")) });
            Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 2 });
            const nativeMatchMedia = window.matchMedia.bind(window);
            Object.defineProperty(window, "matchMedia", {
              configurable: true,
              value: (query: string) => {
                const list = nativeMatchMedia(query);
                if (query === "(pointer: coarse)") Object.defineProperty(list, "matches", { configurable: true, value: true });
                return list;
              }
            });
          });
          const page = await fallbackContext.newPage(); const errors: string[] = []; page.on("pageerror", e => errors.push(e.message));
          await page.goto(`${base}/approval`);
          await page.bringToFront();
          await page.getByRole("combobox", { name: "Business" }).selectOption(String(bid));
          const section = (name: RegExp) => page.getByRole("region", { name });
          await section(/^Ready to post · 2$/).waitFor();
          assert.equal(await section(/^Ready to post/).getByRole("article", { name: new RegExp(`^Post #${fallbackDraft} `) }).count(), 1, "approved drafts start in Ready to post");
          const card = page.getByRole("article", { name: new RegExp(`^Post #${fallbackDraft} `) });
          await card.getByText("Approved", { exact: true }).waitFor();

          // The fallback, not a Post button.
          assert.equal(await card.getByRole("button", { name: "Post", exact: true }).count(), 0, "no share button when files can't be shared");
          assert.equal(await card.getByRole("button", { name: "Download image" }).count(), 1);
          assert.equal(await card.getByRole("button", { name: "Copy caption" }).count(), 1);
          assert.equal(await card.getByRole("button", { name: "Mark as posted" }).count(), 1);

          // Copy caption writes the real caption and says what to do with it.
          await card.getByRole("button", { name: "Copy caption" }).click();
          await card.getByText(SHARED_HINT).waitFor();

          // Download image saves the owner-protected PNG with a stable name.
          const downloading = page.waitForEvent("download");
          await card.getByRole("button", { name: "Download image" }).click();
          assert.equal((await downloading).suggestedFilename(), `praiseloop-${fallbackDraft}.png`);

          // Mark as posted goes through the existing status route with the card's version.
          const status = page.waitForResponse(r => r.url().endsWith("/api/drafts/status") && r.request().method() === "POST");
          await card.getByRole("button", { name: "Mark as posted" }).click();
          assert.equal((await status).status(), 200);
          // A shared post lands in Schedule → Past, not on This Week (#330).
          assert.equal(await section(/^Posted/).count(), 0);
          await page.goto(`${base}/schedule?view=past`);
          const past = page.getByRole("region", { name: /^Past posts · 1$/ });
          await past.waitFor();
          await past.getByText("Synthetic fallback quote").waitFor();
          assert.equal(await past.locator(".pl-past-row").count(), 1);
          assert.deepEqual(errors, []);
          await fallbackContext.close();

          // Computer: file sharing is available, but the system share menu has
          // no Instagram/Facebook target, so it must not open (#311).
          const desktopContext = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
          await desktopContext.addCookies([{ name: "next-auth.session-token", value: "share-session", url: base }]);
          await desktopContext.grantPermissions(["clipboard-write"], { origin: base });
          await desktopContext.addInitScript(() => {
            Object.defineProperty(navigator, "canShare", { configurable: true, value: () => true });
            Object.defineProperty(navigator, "share", { configurable: true, value: () => Promise.reject(new Error("share sheet must not open on a computer")) });
            Object.defineProperty(navigator, "maxTouchPoints", { configurable: true, value: 0 });
            const nativeMatchMedia = window.matchMedia.bind(window);
            Object.defineProperty(window, "matchMedia", {
              configurable: true,
              value: (query: string) => {
                const list = nativeMatchMedia(query);
                if (query === "(pointer: coarse)") Object.defineProperty(list, "matches", { configurable: true, value: false });
                return list;
              }
            });
            const nativeWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
            Object.defineProperty(navigator.clipboard, "writeText", {
              configurable: true,
              value: async (text: string) => {
                (window as unknown as { __copiedCaption?: string }).__copiedCaption = text;
                await nativeWrite(text);
              }
            });
          });
          const desktopPage = await desktopContext.newPage(); const desktopErrors: string[] = []; desktopPage.on("pageerror", e => desktopErrors.push(e.message));
          await desktopPage.goto(`${base}/approval`);
          await desktopPage.getByRole("combobox", { name: "Business" }).selectOption(String(bid));
          const desktopSection = (name: RegExp) => desktopPage.getByRole("region", { name });
          await desktopSection(/^Ready to post · 1$/).waitFor();
          const desktopCard = desktopPage.getByRole("article", { name: new RegExp(`^Post #${desktopDraft} `) });
          await desktopCard.getByText("Approved", { exact: true }).waitFor();

          assert.equal(await desktopCard.getByRole("button", { name: "Post", exact: true }).count(), 0, "no share sheet on desktop");
          const save = desktopCard.getByRole("button", { name: "Save image & copy caption" });
          assert.equal(await save.count(), 1);
          await desktopCard.getByText(/saves the image and copies the caption/i).waitFor();

          const desktopDownload = desktopPage.waitForEvent("download");
          await save.click();
          assert.equal((await desktopDownload).suggestedFilename(), `praiseloop-${desktopDraft}.png`);
          await desktopCard.getByText(/Image saved and caption copied\. Post it in/).waitFor();
          await desktopCard.getByText("Did you post it?").waitFor();

          // The saved/copied line links to the two places an owner can post,
          // and neither link leaves the app's tab open to the referrer.
          const meta = desktopCard.getByRole("link", { name: "Meta Business Suite" });
          const instagram = desktopCard.getByRole("link", { name: "instagram.com" });
          assert.equal(await meta.getAttribute("href"), "https://business.facebook.com/");
          assert.equal(await instagram.getAttribute("href"), "https://www.instagram.com/");
          for (const link of [meta, instagram]) {
            assert.equal(await link.getAttribute("target"), "_blank");
            assert.equal(await link.getAttribute("rel"), "noreferrer");
          }
          assert.equal(await desktopPage.evaluate(() => (window as unknown as { __copiedCaption?: string }).__copiedCaption), "Synthetic desktop caption");

          // Yes records it through the same status route as the phone flow.
          const desktopStatus = desktopPage.waitForResponse(r => r.url().endsWith("/api/drafts/status") && r.request().method() === "POST");
          await desktopCard.getByRole("button", { name: "Yes, I posted it" }).click();
          assert.equal((await desktopStatus).status(), 200);
          await desktopPage.goto(`${base}/schedule?view=past`);
          const desktopPast = desktopPage.getByRole("region", { name: /^Past posts · 2$/ });
          await desktopPast.waitFor();
          await desktopPast.getByText("Synthetic fallback quote").waitFor();
          await desktopPast.getByText("Synthetic desktop quote").waitFor();
          assert.deepEqual(desktopErrors, []);
          await desktopContext.close();
        } finally { await browser.close(); }
      });

      for (const id of [fallbackDraft, desktopDraft]) {
        const row = (await c.query("SELECT status, shared_at FROM draft_posts WHERE id=$1", [id])).rows[0];
        assert.equal(row.status, "shared");
        assert.ok(row.shared_at, "shared_at records when the owner reported it");
        const event = (await c.query("SELECT actor_id, action, reason, from_status, to_status FROM draft_events WHERE draft_id=$1 ORDER BY id DESC LIMIT 1", [id])).rows[0];
        assert.deepEqual(event, { actor_id: "share-owner", action: "status", reason: "owner_shared", from_status: "approved", to_status: "shared" });
      }
      console.log(JSON.stringify({ event: "synthetic_web_share_fallback_and_desktop_walkthrough", shareCalls: 0 }));
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
