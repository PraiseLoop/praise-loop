import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import type { PoolClient } from "pg";
import { databaseFixture } from "../support/db-fixture";
import { createMobileSession } from "../../lib/mobileSessions";
import type { EmailEnvelope, EmailTransport } from "../../lib/email";
import { approvalPostUrl, dueSlot, postingReminderEmail, reminderSettingsUrl, reminderTick } from "../../lib/services/postingReminder";

const ORIGIN = "http://localhost:3000";
// 2026-12-01 is a Tuesday: 10:30 in New York (EST) is 15:30 UTC.
const NY_TIME = new Date("2026-12-01T15:30:00Z");
const UTC_TIME = new Date("2026-12-01T10:30:00Z");
const TUE = [{ weekday: 2, time: "10:00" }];

function recording(fail = false) {
  const sent: EmailEnvelope[] = [];
  const transport: EmailTransport = {
    name: "fake",
    from: "Praise Loop <no-reply@praiseloop.invalid>",
    async send(envelope) {
      if (fail) throw new Error("synthetic transport failure");
      sent.push(envelope);
      return { transport: "fake", accepted: true, id: `synthetic-${sent.length}` };
    }
  };
  return { sent, transport };
}

async function owner(client: PoolClient, id: string, email: string | null, enabled = true) {
  await client.query(
    'INSERT INTO auth_users(id,email,"emailVerified",posting_reminder_enabled) VALUES($1,$2,now(),$3)',
    [id, email, enabled]
  );
}

async function business(client: PoolClient, ownerId: string, name: string, timezone: string, slots = TUE) {
  return (await client.query(
    "INSERT INTO businesses(name,timezone,owner_id,posting_slots) VALUES($1,$2,$3,$4::jsonb) RETURNING id",
    [name, timezone, ownerId, JSON.stringify(slots)]
  )).rows[0].id as string;
}

async function draft(client: PoolClient, businessId: string, createdAt: string, status = "approved") {
  return (await client.query(
    "INSERT INTO draft_posts(business_id,quote_text,caption_text,image_path,status,created_at) VALUES($1,'SECRET REVIEW','SECRET CAPTION','/api/media/x.png',$2,$3) RETURNING id",
    [businessId, status, createdAt]
  )).rows[0].id as string;
}

async function claims(client: PoolClient, businessId: string) {
  return (await client.query(
    `SELECT to_char(local_date,'YYYY-MM-DD') AS local_date, draft_id::text AS draft_id, state, sent_at
     FROM posting_reminders WHERE business_id=$1 ORDER BY local_date`,
    [businessId]
  )).rows;
}

async function pure() {
  const template = postingReminderEmail({
    businessName: "Synthetic Café",
    postUrl: approvalPostUrl(ORIGIN, 42, 7),
    settingsUrl: reminderSettingsUrl(ORIGIN)
  });
  assert.equal(template.subject, "Today's post is ready");
  assert.match(template.text, /Synthetic Café has a post approved and ready to share today\./);
  assert.match(template.text, /http:\/\/localhost:3000\/approval\?businessId=42#post-7/);
  assert.match(template.text, /http:\/\/localhost:3000\/account#posting-reminders/);
  assert.doesNotMatch(template.text, /SECRET/);
  const sanitized = postingReminderEmail({ businessName: "One\nTwo", postUrl: "u", settingsUrl: "s" });
  assert.match(sanitized.text, /One Two has a post approved/);
  assert.doesNotMatch(sanitized.text, /One\nTwo/);

  // The same instant is a posting day in New York but not at 10:00 UTC.
  assert.deepEqual(dueSlot(TUE, "America/New_York", NY_TIME), TUE[0]);
  assert.equal(dueSlot(TUE, "UTC", NY_TIME), null);
  assert.equal(dueSlot(TUE, "America/New_York", new Date("2026-12-01T14:59:00Z")), null);
  assert.deepEqual(dueSlot(TUE, "America/New_York", new Date("2026-12-01T17:59:00Z")), TUE[0]);
  assert.equal(dueSlot(TUE, "America/New_York", new Date("2026-12-01T18:01:00Z")), null);
  assert.equal(dueSlot(TUE, "America/New_York", new Date("2026-12-02T15:30:00Z")), null);
  assert.equal(dueSlot([], "UTC", UTC_TIME), null);
  assert.equal(dueSlot(TUE, "Not/AZone", UTC_TIME), null);
  assert.equal(dueSlot([{ weekday: 2, time: "bad" }], "UTC", UTC_TIME), null);
}

async function main() {
  process.env.NEXTAUTH_URL = ORIGIN;
  await pure();

  await databaseFixture(async client => {
    // Timezone, oldest-draft link, one per local day and a clean log.
    await owner(client, "reminder-ny", "ny-reminder@example.invalid");
    const bny = await business(client, "reminder-ny", "Synthetic NY Café", "America/New_York");
    const older = await draft(client, bny, "2026-11-30T12:00:00Z");
    const newer = await draft(client, bny, "2026-12-01T09:00:00Z");
    const first = recording();
    const lines: string[] = [];
    const original = { log: console.log, error: console.error };
    const savedLogLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug";
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      assert.deepEqual(await reminderTick({ transport: first.transport, now: NY_TIME }), { sent: 1 });
    } finally {
      console.log = original.log;
      console.error = original.error;
      if (savedLogLevel === undefined) delete process.env.LOG_LEVEL; else process.env.LOG_LEVEL = savedLogLevel;
    }
    assert.equal(first.sent.length, 1);
    assert.equal(first.sent[0].to, "ny-reminder@example.invalid");
    assert.equal(first.sent[0].subject, "Today's post is ready");
    assert.match(first.sent[0].text, new RegExp(`/approval\\?businessId=${bny}#post-${older}`));
    assert.doesNotMatch(first.sent[0].text, new RegExp(`#post-${newer}`));
    assert.deepEqual(await claims(client, bny), [{
      local_date: "2026-12-01", draft_id: String(older), state: "sent", sent_at: NY_TIME
    }]);
    assert.ok(lines.some(line => line.includes("posting_reminder_sent")));
    assert.ok(lines.every(line => !line.includes("ny-reminder@example.invalid")), "the address is never logged");

    // A restart, a second worker and a later hour on the same local day do nothing.
    assert.deepEqual(await reminderTick({ transport: recording().transport, now: NY_TIME }), { sent: 0 });
    assert.deepEqual(await reminderTick({ transport: recording().transport, now: new Date("2026-12-01T18:30:00Z") }), { sent: 0 });
    // Wednesday is not a posting day for this business.
    const wed = new Date("2026-12-02T15:30:00Z");
    assert.deepEqual(await reminderTick({ transport: recording().transport, now: wed }), { sent: 0 });
    await client.query("UPDATE businesses SET posting_slots=$2::jsonb WHERE id=$1", [bny, JSON.stringify([...TUE, { weekday: 3, time: "10:00" }])]);
    const nextDay = recording();
    assert.deepEqual(await reminderTick({ transport: nextDay.transport, now: wed }), { sent: 1 });
    assert.match(nextDay.sent[0].text, new RegExp(`#post-${older}`));
    assert.equal((await claims(client, bny)).length, 2);

    // Before, in and after the three-hour window in the business's own clock.
    await owner(client, "reminder-window", "window-reminder@example.invalid");
    const bwin = await business(client, "reminder-window", "Synthetic Window", "UTC");
    await draft(client, bwin, "2026-11-30T12:00:00Z");
    const before = recording();
    assert.deepEqual(await reminderTick({ transport: before.transport, now: new Date("2026-12-01T09:59:00Z") }), { sent: 0 });
    assert.equal(before.sent.length, 0);
    assert.equal((await claims(client, bwin)).length, 0);
    const punctual = recording();
    assert.deepEqual(await reminderTick({ transport: punctual.transport, now: new Date("2026-12-01T10:00:00Z") }), { sent: 1 });
    assert.equal(punctual.sent.length, 1);

    await owner(client, "reminder-late", "late-reminder@example.invalid");
    const blate = await business(client, "reminder-late", "Synthetic Late", "UTC", [{ weekday: 2, time: "13:00" }]);
    await draft(client, blate, "2026-11-30T12:00:00Z");
    const stale = recording();
    assert.deepEqual(await reminderTick({ transport: stale.transport, now: new Date("2026-12-01T16:01:00Z") }), { sent: 0 });
    assert.equal(stale.sent.length, 0);
    const stillDue = recording();
    assert.deepEqual(await reminderTick({ transport: stillDue.transport, now: new Date("2026-12-01T15:59:00Z") }), { sent: 1 });
    assert.equal(stillDue.sent.length, 1);
    assert.equal((await claims(client, blate))[0].state, "sent");

    // No approved draft, then an already shared one: neither gets a claim.
    await owner(client, "reminder-none", "none-reminder@example.invalid");
    const bnone = await business(client, "reminder-none", "Synthetic None", "UTC");
    const waiting = await draft(client, bnone, "2026-11-30T12:00:00Z", "draft");
    const empty = recording();
    assert.deepEqual(await reminderTick({ transport: empty.transport, now: UTC_TIME }), { sent: 0 });
    assert.equal((await claims(client, bnone)).length, 0);
    await client.query("UPDATE draft_posts SET status='shared' WHERE id=$1", [waiting]);
    assert.deepEqual(await reminderTick({ transport: recording().transport, now: UTC_TIME }), { sent: 0 });
    assert.equal((await claims(client, bnone)).length, 0);
    await client.query("UPDATE draft_posts SET status='approved' WHERE id=$1", [waiting]);
    assert.deepEqual(await reminderTick({ transport: recording().transport, now: UTC_TIME }), { sent: 1 });
    assert.equal((await claims(client, bnone))[0].draft_id, String(waiting));

    // Opt-out: off sends nothing and claims nothing; the account switch turns it back on.
    await owner(client, "reminder-off", "off-reminder@example.invalid", false);
    const boff = await business(client, "reminder-off", "Synthetic Off", "UTC");
    await draft(client, boff, "2026-11-30T12:00:00Z");
    const optedOut = recording();
    assert.deepEqual(await reminderTick({ transport: optedOut.transport, now: UTC_TIME }), { sent: 0 });
    assert.equal((await claims(client, boff)).length, 0);

    const route = require("../../app/api/account/preferences/route");
    const session = await createMobileSession("reminder-off");
    const request = (method: string, body?: unknown) => new NextRequest(`${ORIGIN}/api/account/preferences`, {
      method,
      headers: { authorization: `Bearer ${session.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.deepEqual(await (await route.GET(request("GET"))).json(), { weeklyEmailEnabled: true, postingReminderEnabled: false });
    assert.equal((await route.PATCH(request("PATCH", { postingReminderEnabled: "yes" }))).status, 400);
    assert.equal((await route.PATCH(request("PATCH", {}))).status, 400);
    const enabled = await route.PATCH(request("PATCH", { postingReminderEnabled: true }));
    assert.equal(enabled.status, 200);
    assert.deepEqual(await enabled.json(), { weeklyEmailEnabled: true, postingReminderEnabled: true });
    assert.equal((await client.query("SELECT posting_reminder_enabled FROM auth_users WHERE id='reminder-off'")).rows[0].posting_reminder_enabled, true);
    const backOn = recording();
    assert.deepEqual(await reminderTick({ transport: backOn.transport, now: UTC_TIME }), { sent: 1 });
    assert.equal(backOn.sent.length, 1);

    // Two concurrent ticks: the unique key on (business_id, local_date) makes one win.
    await owner(client, "reminder-race", "race-reminder@example.invalid");
    const brace = await business(client, "reminder-race", "Synthetic Race", "UTC");
    await draft(client, brace, "2026-11-30T12:00:00Z");
    const raceA = recording(), raceB = recording();
    const results = await Promise.all([
      reminderTick({ transport: raceA.transport, now: UTC_TIME }),
      reminderTick({ transport: raceB.transport, now: UTC_TIME })
    ]);
    assert.equal(results[0].sent + results[1].sent, 1);
    assert.equal(raceA.sent.length + raceB.sent.length, 1);
    assert.equal((await claims(client, brace)).length, 1);

    // A provider failure is recorded once and never retried for the same day.
    await owner(client, "reminder-fail", "fail-reminder@example.invalid");
    const bfail = await business(client, "reminder-fail", "Synthetic Fail", "UTC");
    await draft(client, bfail, "2026-11-30T12:00:00Z");
    const failing = recording(true);
    assert.deepEqual(await reminderTick({ transport: failing.transport, now: UTC_TIME }), { sent: 0 });
    assert.equal((await claims(client, bfail))[0].state, "failed");
    const retry = recording();
    assert.deepEqual(await reminderTick({ transport: retry.transport, now: UTC_TIME }), { sent: 0 });
    assert.equal(retry.sent.length, 0);

    // Without a base URL there is no link, so nothing is claimed or sent.
    await owner(client, "reminder-nourl", "nourl-reminder@example.invalid");
    const bnourl = await business(client, "reminder-nourl", "Synthetic No URL", "UTC");
    await draft(client, bnourl, "2026-11-30T12:00:00Z");
    const savedUrl = process.env.NEXTAUTH_URL;
    delete process.env.NEXTAUTH_URL;
    try {
      const noUrl = recording();
      assert.deepEqual(await reminderTick({ transport: noUrl.transport, now: UTC_TIME }), { sent: 0 });
      assert.equal((await claims(client, bnourl)).length, 0);
    } finally {
      process.env.NEXTAUTH_URL = savedUrl;
    }
    const restored = recording();
    assert.deepEqual(await reminderTick({ transport: restored.transport, now: UTC_TIME }), { sent: 1 });
    assert.equal(restored.sent.length, 1);

    // No verified address: no send and no claim; a verified linked method is enough.
    await owner(client, "reminder-noaddr", null);
    const bnoaddr = await business(client, "reminder-noaddr", "Synthetic No Address", "UTC");
    await draft(client, bnoaddr, "2026-11-30T12:00:00Z");
    const noAddress = recording();
    assert.deepEqual(await reminderTick({ transport: noAddress.transport, now: UTC_TIME }), { sent: 0 });
    assert.equal((await claims(client, bnoaddr)).length, 0);
    await client.query(
      "INSERT INTO auth_accounts(provider,provider_account_id,owner_id,email) VALUES('google','noaddr-sub','reminder-noaddr','linked-reminder@example.invalid')"
    );
    const withAddress = recording();
    assert.deepEqual(await reminderTick({ transport: withAddress.transport, now: UTC_TIME }), { sent: 1 });
    assert.equal(withAddress.sent[0].to, "linked-reminder@example.invalid");

    // Deleting the linked draft keeps the day's claim (so no second email that day)
    // and only clears the link; deleting the business removes its history.
    await client.query("DELETE FROM draft_posts WHERE id=$1", [older]);
    const kept = await claims(client, bny);
    assert.equal(kept.length, 2, "the claims survive the draft");
    assert.ok(kept.every(row => row.draft_id === null), "the link to the deleted draft is cleared");
    await client.query("DELETE FROM businesses WHERE id=$1", [bnourl]);
    assert.equal((await claims(client, bnourl)).length, 0);
  });

  console.log("posting-day reminder template, timezone, window, idempotency, opt-out, link and cascade tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
