import { query } from "../db";

// Owner-level email preferences. Both switches are on by default and the account
// page exposes them together; the emails link back to their own section there.
export type EmailPreferences = { weeklyEmailEnabled: boolean; postingReminderEnabled: boolean };
export type EmailPreferencesPatch = { weeklyEmailEnabled?: unknown; postingReminderEnabled?: unknown };

export async function emailPreferencesFor(ownerId: string): Promise<EmailPreferences> {
  const row = (await query<{ weekly_email_enabled: boolean; posting_reminder_enabled: boolean }>(
    "SELECT weekly_email_enabled, posting_reminder_enabled FROM auth_users WHERE id=$1",
    [ownerId]
  )).rows[0];
  if (!row) throw new Error("Owner not found");
  return { weeklyEmailEnabled: row.weekly_email_enabled, postingReminderEnabled: row.posting_reminder_enabled };
}

/** Apply just the switch(es) present in the patch; reject unknown or non-boolean values. */
export async function setEmailPreferences(
  ownerId: string,
  patch: EmailPreferencesPatch
): Promise<EmailPreferences | { error: string }> {
  const weekly = Object.prototype.hasOwnProperty.call(patch, "weeklyEmailEnabled");
  const reminder = Object.prototype.hasOwnProperty.call(patch, "postingReminderEnabled");
  if (!weekly && !reminder) return { error: "Choose an email setting to change" };
  if (weekly && typeof patch.weeklyEmailEnabled !== "boolean") return { error: "Choose whether to send the weekly email" };
  if (reminder && typeof patch.postingReminderEnabled !== "boolean") return { error: "Choose whether to send posting-day reminders" };

  const values: unknown[] = [ownerId];
  const sets: string[] = [];
  if (weekly) { values.push(patch.weeklyEmailEnabled); sets.push(`weekly_email_enabled=$${values.length}`); }
  if (reminder) { values.push(patch.postingReminderEnabled); sets.push(`posting_reminder_enabled=$${values.length}`); }
  const updated = await query(`UPDATE auth_users SET ${sets.join(",")} WHERE id=$1`, values);
  if (!updated.rowCount) throw new Error("Owner not found");
  return emailPreferencesFor(ownerId);
}

export async function setWeeklyEmailEnabled(ownerId: string, input: unknown): Promise<EmailPreferences | { error: string }> {
  return setEmailPreferences(ownerId, { weeklyEmailEnabled: input });
}
