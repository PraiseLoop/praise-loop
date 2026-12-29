// What an approval card says about posting to Google (#312). Pure; only fixed
// sentences are shown, never a stored code or provider text.
export type GooglePostFields = {
  google_state?: string | null;
  google_error_code?: string | null;
  google_link?: string | null;
  /** The post was edited or remade after it was sent. */
  google_outdated?: boolean;
};

export type GooglePostView = {
  headline: string;
  detail: string | null;
  link: string | null;
  /** Whether "Post to Google" may be offered (again). */
  canPost: boolean;
  actions: ("posted" | "not_posted")[];
};

const errors: Record<string, string> = {
  needs_reconnect: "Google no longer allows access. Reconnect your profile on the Reviews page, then try again.",
  not_connected: "Your Google Business Profile isn’t connected. Connect it on the Reviews page, then try again.",
  no_access: "Google didn’t let us post to this profile.",
  refused: "Google didn’t accept this post.",
  rate_limited: "Google asked us to slow down and we stopped trying.",
  plan_required: "Posting to Google is included in Pro and Business.",
  draft_changed: "The post changed before it was sent.",
  late: "We couldn’t send it in time.",
  owner_reported_not_posted: "You told us it wasn’t posted."
};

function httpsLink(value: string | null | undefined): string | null {
  try { return value && new URL(value).protocol === "https:" ? value : null; } catch { return null; }
}

export function googlePostView(draft: GooglePostFields): GooglePostView | null {
  const view = (headline: string, detail: string | null, extra: Partial<GooglePostView> = {}): GooglePostView =>
    ({ headline, detail, link: null, canPost: false, actions: [], ...extra });
  switch (draft.google_state) {
    case "queued":
    case "submitting":
      return view("Sending to Google…", "This usually takes a minute or two.");
    case "processing":
      return view("Google is checking your post", "It will show on your profile once Google approves it.");
    case "live":
      return view(draft.google_outdated ? "An earlier version was posted to Google" : "Posted to Google", null, { link: httpsLink(draft.google_link) });
    case "rejected":
      return view("Google didn’t publish this post", "It didn’t pass Google’s content rules. You can edit it and try again.", { canPost: true });
    case "drafted":
      return view("Test mode: nothing was posted to Google", null, { canPost: true });
    case "unknown":
      return view("We’re not sure Google got this", "Check your Google Business Profile, then tell us what you see.", { actions: ["posted", "not_posted"] });
    case "error":
      return view("Not posted to Google", errors[draft.google_error_code ?? ""] ?? "Something went wrong sending it.", { canPost: true });
    default:
      return null;
  }
}
