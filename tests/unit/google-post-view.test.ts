import assert from "node:assert/strict";
import { googlePostView } from "../../lib/posting/googlePostView";

// What the approval card says about a Google post (#312).
assert.equal(googlePostView({ google_state: null }), null);
assert.equal(googlePostView({}), null);
for (const state of ["queued", "submitting", "processing"]) {
  const view = googlePostView({ google_state: state })!;
  assert.equal(view.canPost, false, state);
  assert.deepEqual(view.actions, [], state);
}
const live = googlePostView({ google_state: "live", google_link: "https://search.google.example/p" })!;
assert.equal(live.headline, "Posted to Google");
assert.equal(live.link, "https://search.google.example/p");
assert.equal(live.canPost, false);
assert.equal(googlePostView({ google_state: "live", google_link: "javascript:alert(1)" })!.link, null);
assert.equal(googlePostView({ google_state: "rejected" })!.canPost, true);
assert.equal(googlePostView({ google_state: "drafted" })!.canPost, true);
const unknown = googlePostView({ google_state: "unknown" })!;
assert.equal(unknown.canPost, false);
assert.deepEqual(unknown.actions, ["posted", "not_posted"]);
const failed = googlePostView({ google_state: "error", google_error_code: "SECRET_RAW" })!;
assert.equal(failed.canPost, true);
assert.equal(JSON.stringify(failed).includes("SECRET_RAW"), false);
assert.match(googlePostView({ google_state: "error", google_error_code: "needs_reconnect" })!.detail!, /Reconnect/);
assert.equal(googlePostView({ google_state: "live", google_outdated: true })!.headline, "An earlier version was posted to Google");
console.log("google post view tests passed");
