import assert from "node:assert/strict";
import { postingView } from "../../lib/posting/postingView";

// Pure rules behind the posting status on the web approval cards (#29 part 4).
// Since the 2026-11-27 provider removal the copy is provider-neutral: direct Meta
// publishing is the only automatic route and the share sheet is the pilot route.
// The API routes are covered elsewhere; this suite only checks the wording, the
// actions and the link safety of what the card renders.
function main() {
  // Waiting for its time: only a queued scheduled draft can be cancelled.
  assert.deepEqual(postingView({ status: "scheduled", provider_state: "queued" }), {
    tone: "info",
    headline: "Waiting for its time",
    detail: "It will be sent to Instagram or Facebook at the scheduled time.",
    link: null,
    actions: ["cancel"]
  });
  assert.equal(postingView({ status: "approved", provider_state: "queued" }), null);

  // In flight: status only, no action while the provider has it.
  assert.deepEqual(postingView({ status: "scheduled", provider_state: "submitting" }), {
    tone: "info",
    headline: "Sending to Instagram or Facebook…",
    detail: null,
    link: null,
    actions: []
  });
  assert.deepEqual(postingView({ status: "scheduled", provider_state: "submitted" }), {
    tone: "info",
    headline: "Sent — waiting for it to go out",
    detail: null,
    link: null,
    actions: []
  });

  // Unknown: the owner is the only one who can say what happened.
  assert.deepEqual(postingView({ status: "scheduled", provider_state: "unknown" }), {
    tone: "warn",
    headline: "We couldn’t confirm this post",
    detail: "Check your Instagram or Facebook, then tell us what happened.",
    link: null,
    actions: ["posted", "not_posted"]
  });
  assert.equal(postingView({ status: "failed", provider_state: "unknown" }), null);

  // Posted: only an absolute HTTPS link is shown.
  const posted = { status: "published", provider_state: "sent" };
  assert.deepEqual(postingView({ ...posted, posting_link: "https://instagram.example/p/synthetic" }), {
    tone: "good",
    headline: "Posted",
    detail: null,
    link: "https://instagram.example/p/synthetic",
    actions: []
  });
  for (const bad of ["javascript:alert(1)", "http://x", "//x", "", null, undefined]) {
    const view = postingView({ ...posted, posting_link: bad });
    assert.equal(view?.link, null, `refuses ${String(bad)}`);
  }
  assert.equal(postingView({ status: "scheduled", provider_state: "sent", posting_link: "https://instagram.example/p/synthetic" }), null);

  // Test mode: nothing was published, the draft returns to Approved.
  assert.deepEqual(postingView({ status: "approved", provider_state: "drafted" }), {
    tone: "info",
    headline: "Test mode: nothing was posted",
    detail: "Automatic posting was in test mode, so this post was not sent.",
    link: null,
    actions: []
  });
  assert.equal(postingView({ status: "draft", provider_state: "drafted" }), null);

  // Failed: the posting error code gives the sentence, never the raw code.
  const errors: Record<string, string> = {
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
  for (const [code, detail] of Object.entries(errors)) {
    for (const state of ["error", "missed"]) {
      assert.deepEqual(postingView({ status: "failed", provider_state: state, posting_error_code: code }), {
        tone: "bad",
        headline: "Not posted",
        detail,
        link: null,
        actions: ["approve_again"]
      });
      const view = postingView({ status: "failed", provider_state: state, posting_error_code: code });
      assert.ok(!view?.detail?.includes(code), `${code} does not leak the raw code`);
    }
  }
  const fallback = "Something went wrong sending it.";
  assert.equal(postingView({ status: "failed", provider_state: "error", posting_error_code: "not_a_code" })?.detail, fallback);
  assert.equal(postingView({ status: "failed", provider_state: "missed", posting_error_code: null })?.detail, fallback);
  assert.equal(postingView({ status: "failed", provider_state: "error" })?.detail, fallback);
  assert.equal(postingView({ status: "failed", provider_state: "queued" }), null);

  // A Meta provider value and a legacy one render the same neutral copy.
  for (const provider of ["meta", null, "legacy"]) {
    assert.equal(postingView({ status: "scheduled", provider_state: "queued", posting_provider: provider })?.detail, "It will be sent to Instagram or Facebook at the scheduled time.");
    assert.equal(postingView({ status: "failed", provider_state: "error", posting_provider: provider, posting_error_code: "rejected" })?.detail, errors.rejected);
  }

  // Nothing to say: plain drafts, generation failures and shared drafts.
  assert.equal(postingView({}), null);
  assert.equal(postingView({ status: "draft" }), null);
  assert.equal(postingView({ status: "failed", posting_error_code: "generation_failed" }), null);
  assert.equal(postingView({ status: "shared", provider_state: "sent" }), null);
  assert.deepEqual(postingView({
    status: null,
    provider_state: null,
    posting_mode: null,
    posting_error_code: null,
    posting_link: null,
    posting_sent_at: null,
    scheduled_for: null
  }), null);

  console.log("posting view pure tests passed");
}
main();
