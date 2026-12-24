// Pure wording and action rules for the posting status on the web approval cards
// (#29 part 4). No fetch and no DOM: the card renders these and the tests exercise
// them directly. Since 2026-11-27 the copy is provider-neutral; direct Meta
// publishing is the only automatic route and the share sheet is the pilot route.

export type PostingTone = "info" | "good" | "warn" | "bad";
export type PostingAction = "cancel" | "posted" | "not_posted" | "approve_again";

export type PostingView = {
  tone: PostingTone;
  headline: string;
  detail: string | null;
  link: string | null;
  actions: PostingAction[];
};

export type PostingDraft = {
  status?: string | null;
  provider_state?: string | null;
  posting_provider?: string | null;
  posting_mode?: string | null;
  posting_error_code?: string | null;
  posting_link?: string | null;
  posting_sent_at?: string | null;
  scheduled_for?: string | null;
};

// The only codes an owner sees are the sentences below; an unknown code falls
// back to a plain sentence rather than putting the raw value on the page.
const POSTING_ERRORS: Record<string, string> = {
  late: "It was more than 2 hours past its time, so it wasn’t sent.",
  needs_reconnect: "Instagram or Facebook needs to be reconnected.",
  no_connection: "Instagram or Facebook isn’t connected for this business.",
  not_connected: "Instagram or Facebook isn’t connected for this business.",
  not_configured: "Automatic posting isn’t fully set up on our side yet. This post wasn’t sent.",
  no_channel: "No Instagram or Facebook account is chosen for this business.",
  rejected: "Instagram or Facebook didn’t accept this post.",
  page_cannot_publish: "The Facebook Page doesn’t allow this app to publish.",
  instagram_unavailable: "The Facebook Page has no linked Instagram account.",
  container_unavailable: "The Instagram upload expired before it could be published.",
  caption_too_long: "The caption is too long for Instagram (2,200 characters).",
  too_many_hashtags: "Instagram accepts at most 30 hashtags in a caption.",
  rate_limited: "Instagram or Facebook is limiting how often we can post. It wasn’t sent.",
  retry_exhausted: "Instagram or Facebook kept failing. This post wasn’t sent.",
  draft_unavailable: "The caption or image changed before it was sent.",
  media_url_unavailable: "The image link couldn’t be made.",
  plan_required: "Automatic posting is included in Pro and Business. This post wasn’t sent.",
  provider_removed: "Automatic posting through the old provider is no longer available. Post this from your phone.",
  owner_reported_not_posted: "You told us it wasn’t posted."
};

// Only an absolute HTTPS address is shown as a link to a published post.
function httpsLink(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value).protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

export function postingView(draft: PostingDraft): PostingView | null {
  const state = draft.provider_state;

  if (state === "queued" && draft.status === "scheduled") {
    return {
      tone: "info",
      headline: "Waiting for its time",
      detail: "It will be sent to Instagram or Facebook at the scheduled time.",
      link: null,
      actions: ["cancel"]
    };
  }

  if (state === "submitting") {
    return { tone: "info", headline: "Sending to Instagram or Facebook…", detail: null, link: null, actions: [] };
  }

  if (state === "submitted") {
    return { tone: "info", headline: "Sent — waiting for it to go out", detail: null, link: null, actions: [] };
  }

  if (state === "unknown" && draft.status === "scheduled") {
    return {
      tone: "warn",
      headline: "We couldn’t confirm this post",
      detail: "Check your Instagram or Facebook, then tell us what happened.",
      link: null,
      actions: ["posted", "not_posted"]
    };
  }

  if (state === "sent" && draft.status === "published") {
    return { tone: "good", headline: "Posted", detail: null, link: httpsLink(draft.posting_link), actions: [] };
  }

  if (state === "drafted" && draft.status === "approved") {
    return {
      tone: "info",
      headline: "Test mode: nothing was posted",
      detail: "Automatic posting was in test mode, so this post was not sent.",
      link: null,
      actions: []
    };
  }

  if (draft.status === "failed" && (state === "error" || state === "missed")) {
    return {
      tone: "bad",
      headline: "Not posted",
      detail: (draft.posting_error_code ? POSTING_ERRORS[draft.posting_error_code] : undefined) ?? "Something went wrong sending it.",
      link: null,
      actions: ["approve_again"]
    };
  }

  return null;
}
