import { NextResponse } from "next/server";
import { currentOwner, ownerRoute } from "../../../../lib/authorization";
import { requestGooglePost, resolveGooglePost } from "../../../../lib/services/googlePosts";

// "Post to Google" (#312). Either an explicit request to publish one approved post
// ({version, confirm: true}), or the owner's answer about an unproven one ({outcome}).
export const POST = ownerRoute(async req => {
  const body = await req.json().catch(() => null);
  const draftPostId = Number(body?.draftPostId);
  const bad = () => NextResponse.json({ error: "draftPostId and either version with confirm, or outcome, are required" }, { status: 400 });
  if (!Number.isSafeInteger(draftPostId) || draftPostId <= 0) return bad();
  let result;
  if (body.outcome === "posted" || body.outcome === "not_posted") {
    result = await resolveGooglePost(currentOwner(), draftPostId, body.outcome === "posted");
  } else if (body.confirm === true && Number.isInteger(body.version)) {
    result = await requestGooglePost(currentOwner(), draftPostId, body.version);
  } else return bad();
  return NextResponse.json(result.error ? { error: result.error } : { ok: true }, { status: result.status });
});
