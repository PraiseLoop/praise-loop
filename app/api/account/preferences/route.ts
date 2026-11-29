import { NextRequest, NextResponse } from "next/server";
import { currentOwner, ownerRoute } from "../../../../lib/authorization";
import { emailPreferencesFor, setEmailPreferences, type EmailPreferencesPatch } from "../../../../lib/services/emailPreferences";

// Owner-wide email preferences. The account page reads and writes the weekly
// "your posts are ready" switch and the posting-day reminder switch here; both
// emails link to their own section on /account.
async function handleGET() {
  return NextResponse.json(await emailPreferencesFor(currentOwner()));
}

async function handlePATCH(req: NextRequest) {
  const body = (await req.json().catch(() => null) as EmailPreferencesPatch | null) ?? {};
  const patch: EmailPreferencesPatch = {};
  if (Object.prototype.hasOwnProperty.call(body, "weeklyEmailEnabled")) patch.weeklyEmailEnabled = body.weeklyEmailEnabled;
  if (Object.prototype.hasOwnProperty.call(body, "postingReminderEnabled")) patch.postingReminderEnabled = body.postingReminderEnabled;
  const result = await setEmailPreferences(currentOwner(), patch);
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  return NextResponse.json(result);
}

export const GET = ownerRoute(handleGET);
export const PATCH = ownerRoute(handlePATCH);
