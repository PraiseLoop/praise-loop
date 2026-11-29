import { query } from "../db";
import { EmailError, getEmailTransport, sendEmail, type EmailTemplate, type EmailTransport } from "../email";
import { log } from "../log";
import { primaryVerifiedOwnerEmail } from "../verifiedEmails";
import { localDayAndMinute, validTimezone, type PostingSlot } from "./postingSlots";
import { appBaseUrl, safeBusinessName } from "./weeklyEmail";

// Posting-day reminders (#310). Owners post approved drafts themselves from the
// phone share sheet: nothing here posts, schedules or changes a draft. The worker
// tick runs after the weekly email and sends one short email when a business's
// posting slot has just passed in its own timezone and an approved draft waits.
// It reuses `businesses.posting_slots` (#010), so the reminder day is the day the
// owner already chose for posting — there is no second schedule.

/** A slot stays "today" for three hours, long enough for a restarted worker but not all night. */
export const REMINDER_WINDOW_MINUTES = 180;

export function approvalPostUrl(base: string, businessId: string | number, draftId: string | number) {
  return `${base}/approval?businessId=${businessId}#post-${draftId}`;
}

export function reminderSettingsUrl(base: string) {
  return `${base}/account#posting-reminders`;
}

export function postingReminderEmail(input: { businessName: string; postUrl: string; settingsUrl: string }): EmailTemplate {
  const business = safeBusinessName(input.businessName);
  return {
    subject: "Today's post is ready",
    text: [
      `${business} has a post approved and ready to share today.`,
      "",
      `Open the post: ${input.postUrl}`,
      "",
      "You are getting this email because posting-day reminders are on for your Praise Loop account.",
      `Turn them off any time: ${input.settingsUrl}`
    ].join("\n")
  };
}

// jsonb from the database is untrusted shape: keep only well-formed slots and
// ignore anything else instead of throwing inside a worker tick.
function slotsOf(value: unknown): PostingSlot[] {
  if (!Array.isArray(value)) return [];
  return value.filter((slot): slot is PostingSlot =>
    !!slot && typeof slot === "object" &&
    Number.isInteger((slot as PostingSlot).weekday) && (slot as PostingSlot).weekday >= 0 && (slot as PostingSlot).weekday <= 6 &&
    typeof (slot as PostingSlot).time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test((slot as PostingSlot).time)
  ).map(slot => ({ weekday: slot.weekday, time: slot.time }));
}

/** The slot whose start has passed within the window on this local day, or null. */
export function dueSlot(postingSlots: unknown, timezone: string, now: Date): PostingSlot | null {
  if (!validTimezone(timezone)) return null;
  const { date, minute } = localDayAndMinute(now, timezone);
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  const slot = slotsOf(postingSlots).find(item => item.weekday === weekday);
  if (!slot) return null;
  const [hour, minuteOfHour] = slot.time.split(":").map(Number);
  const start = hour * 60 + minuteOfHour;
  return minute >= start && minute - start <= REMINDER_WINDOW_MINUTES ? slot : null;
}

function failureReason(error: unknown) {
  return error instanceof EmailError ? error.code : "unexpected";
}

export type PostingReminderOptions = {
  /** Tests inject a fake transport; the worker uses the configured one. */
  transport?: EmailTransport;
  now?: Date;
};

export type PostingReminderResult = { sent: number };

/**
 * Send at most one reminder per business per local day. The delivery row is the
 * claim, so two workers or a restart cannot send twice. Transport errors are
 * recorded as `failed` and never retried: the email is best-effort and this step
 * must never fail the worker's generation tick.
 */
export async function reminderTick(options: PostingReminderOptions = {}): Promise<PostingReminderResult> {
  const now = options.now ?? new Date();
  const base = appBaseUrl();
  if (!base) {
    log.debug("posting_reminder_skipped", { reason: "no_base_url" });
    return { sent: 0 };
  }

  let transport: EmailTransport;
  try {
    transport = options.transport ?? getEmailTransport();
  } catch (error) {
    log.error("posting_reminder_failed", { reason: failureReason(error) });
    return { sent: 0 };
  }

  const candidates = (await query<{
    id: string; owner_id: string; name: string; timezone: string; posting_slots: unknown;
  }>(`SELECT b.id, b.owner_id, b.name, b.timezone, b.posting_slots
      FROM businesses b
      JOIN auth_users u ON u.id=b.owner_id AND u.posting_reminder_enabled
      WHERE b.owner_id IS NOT NULL
      ORDER BY b.id`)).rows;

  let sent = 0;
  for (const business of candidates) {
    const { date: localDate } = localDayAndMinute(now, business.timezone);
    if (!dueSlot(business.posting_slots, business.timezone, now)) continue;

    const draft = (await query<{ id: string }>(
      "SELECT id FROM draft_posts WHERE business_id=$1 AND status='approved' ORDER BY created_at ASC, id ASC LIMIT 1",
      [business.id]
    )).rows[0];
    if (!draft) continue;

    const to = await primaryVerifiedOwnerEmail(business.owner_id);
    if (!to) {
      log.debug("posting_reminder_skipped", { businessId: business.id, reason: "no_verified_address" });
      continue;
    }

    const claimed = await query(
      "INSERT INTO posting_reminders(business_id, local_date, draft_id) VALUES($1,$2,$3) ON CONFLICT (business_id, local_date) DO NOTHING RETURNING business_id",
      [business.id, localDate, draft.id]
    );
    if (!claimed.rowCount) continue;

    try {
      await sendEmail(
        { to, ...postingReminderEmail({
          businessName: business.name,
          postUrl: approvalPostUrl(base, business.id, draft.id),
          settingsUrl: reminderSettingsUrl(base)
        }) },
        { transport, idempotencyKey: `posting-reminder-${business.id}-${localDate}` }
      );
      await query(
        "UPDATE posting_reminders SET state='sent', sent_at=$3 WHERE business_id=$1 AND local_date=$2",
        [business.id, localDate, now]
      );
      sent++;
      log.info("posting_reminder_sent", { businessId: business.id, draftId: draft.id });
    } catch (error) {
      // Best-effort: keep the claim (so nothing retries this day) and never log the address.
      await query(
        "UPDATE posting_reminders SET state='failed' WHERE business_id=$1 AND local_date=$2",
        [business.id, localDate]
      ).catch(() => undefined);
      log.error("posting_reminder_failed", { businessId: business.id, reason: failureReason(error) });
    }
  }
  return { sent };
}
