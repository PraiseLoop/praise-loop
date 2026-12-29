import { query, transaction } from "../db";
import { GoogleApiError, googleBusinessClient, googleBusinessConfig, type GoogleBusinessClient } from "../integrations/googleBusiness";
import { decryptToken, googleReviewSyncEnabled, markConnectionFailure } from "../integrations/googleReviews";
import { errorFields, log } from "../log";
import { availableImage } from "./draftLifecycle";
import { entitlementsFor } from "./entitlements";
import { ensureDraftJpeg } from "./imageRenderer";
import { postingMode, type PostingMode } from "./postingGate";
import { hashImageToken, LIVE_IMAGE_TTL_MS, MAX_RETRY_WAIT_MS, MAX_SUBMIT_ATTEMPTS, newImageToken, publicMediaUrl } from "./postingWorker";

// "Post to Google" (#312). The owner's click on one approved post queues it; that click is the
// authorization, and nothing is ever queued any other way. The worker sends it and reads the
// state back, because a create response is not proof of publication. The POSTING_MODE gate is
// shared with Meta publishing: `off` calls nothing, `draft` preflights only, `live` posts.

/** A request the worker could not send within this window is not sent late. */
export const GOOGLE_POST_LATE_MS = 2 * 60 * 60 * 1000;
/** A row stuck in `submitting` is an unproven outcome (crash mid-call). */
export const GOOGLE_POST_STALE_MS = 10 * 60 * 1000;
/** Stop polling a post Google never settles; the public image link has expired by then. */
export const GOOGLE_POST_GIVE_UP_MS = LIVE_IMAGE_TTL_MS;
const FIRST_POLL_MS = 60_000;
const BATCH = 10;

type Env = Record<string, string | undefined>;
type Client = Pick<GoogleBusinessClient, "refreshAccessToken" | "createLocalPost" | "getLocalPost">;
export type GooglePostDeps = { env?: Env; mode?: PostingMode; now?: () => number; client?: Client };
type Outcome = { status: number; error?: string };

/** The same settings the Google connection needs; without them nothing is offered. */
function configured(env: Env) {
  return googleReviewSyncEnabled(env) && Buffer.from(env.GOOGLE_TOKEN_KEY ?? "", "base64").length === 32
    // Google fetches the image itself, so a live send needs an https address.
    && (postingMode(env) !== "live" || !!publicMediaUrl("probe", "jpg", env));
}

async function activeLocation(businessId: number, ownerId: string): Promise<string | null> {
  const found = await query<{ location_name: string }>(
    "SELECT location_name FROM google_connections WHERE business_id=$1 AND owner_id=$2 AND status='active' AND encrypted_refresh_token IS NOT NULL",
    [businessId, ownerId]
  );
  return found.rows[0]?.location_name ?? null;
}

/** Whether "Post to Google" is offered on this business's approved posts. */
export async function googlePostingAvailable(ownerId: string, businessId: number, env: Env = process.env): Promise<boolean> {
  if (postingMode(env) === "off" || !configured(env)) return false;
  if (!(await entitlementsFor(ownerId)).limits.automaticPosting) return false;
  return !!(await activeLocation(businessId, ownerId));
}

/** Queue one approved post. A failed, rejected or test-mode attempt may be replaced; any other blocks. */
export async function requestGooglePost(ownerId: string, draftId: number, version: number, deps: GooglePostDeps = {}): Promise<Outcome> {
  const env = deps.env ?? process.env;
  const fail = (status: number, error: string) => ({ status, error });
  return transaction(async (c) => {
    const draft = (await c.query(
      "SELECT d.* FROM draft_posts d JOIN businesses b ON b.id=d.business_id WHERE d.id=$1 AND b.owner_id=$2 FOR UPDATE OF d",
      [draftId, ownerId]
    )).rows[0];
    if (!draft) return fail(404, "Draft not found");
    if (postingMode(env) === "off" || !configured(env)) return fail(503, "Posting to Google is not switched on yet");
    if (!(await entitlementsFor(ownerId)).limits.automaticPosting) return fail(403, "Posting to Google is included in Pro and Business plans");
    if (draft.version !== version) return fail(409, "Draft changed; refresh and retry");
    if (draft.status !== "approved" || !String(draft.caption_text).trim() || !(await availableImage(draft.image_path))) {
      return fail(409, "Only approved posts can be posted to Google");
    }
    const location = await activeLocation(Number(draft.business_id), ownerId);
    if (!location) return fail(409, "Connect your Google Business Profile on the Reviews page first");
    await c.query("DELETE FROM google_posts WHERE draft_id=$1 AND state IN ('error','rejected','drafted')", [draftId]);
    const added = await c.query(
      `INSERT INTO google_posts(draft_id,business_id,caption_text,image_path,location_name,requested_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$6) ON CONFLICT DO NOTHING`,
      [draftId, draft.business_id, draft.caption_text, draft.image_path, location, new Date((deps.now ?? Date.now)())]
    );
    return added.rowCount ? { status: 202 } : fail(409, "This post is already on its way to Google");
  });
}

/** The owner checked their profile after an outcome we could not prove. */
export async function resolveGooglePost(ownerId: string, draftId: number, posted: boolean): Promise<Outcome> {
  const owned = await query(
    "SELECT 1 FROM draft_posts d JOIN businesses b ON b.id=d.business_id WHERE d.id=$1 AND b.owner_id=$2",
    [draftId, ownerId]
  );
  if (!owned.rowCount) return { status: 404, error: "Draft not found" };
  const moved = await query(
    `UPDATE google_posts SET state=$2,error_code=$3,image_token_hash=NULL,
       posted_at=CASE WHEN $2='live' THEN now() ELSE NULL END,updated_at=now()
     WHERE draft_id=$1 AND state='unknown'`,
    [draftId, posted ? "live" : "error", posted ? null : "owner_reported_not_posted"]
  );
  return moved.rowCount ? { status: 200 } : { status: 409, error: "This post does not need checking" };
}

export type GooglePostTickResult = { mode: PostingMode; sent: number; live: number; failed: number; unknown: number; requeued: number; drafted: number };
type Counted = Exclude<keyof GooglePostTickResult, "mode">;

/** Ends a row and revokes its image link; a no-op if it already left `from`. */
async function settle(draftId: number, from: string, state: string, at: number, errorCode: string | null = null) {
  const revoke = state !== "unknown";
  const moved = await query(
    `UPDATE google_posts SET state=$3,error_code=$4,updated_at=$5,next_attempt_at=NULL,
       image_token_hash=CASE WHEN $6 THEN NULL ELSE image_token_hash END,
       posted_at=CASE WHEN $3='live' THEN $5::timestamptz ELSE posted_at END
     WHERE draft_id=$1 AND state=$2`,
    [draftId, from, state, errorCode, new Date(at), revoke]
  );
  if (moved.rowCount) (state === "error" || state === "unknown" || state === "rejected" ? log.warn : log.info)("google_post_settled", { draftId, to: state, errorCode: errorCode ?? undefined });
  return !!moved.rowCount;
}

type Connection = { id: string; owner_id: string; location_name: string; encrypted_refresh_token: string | null };
async function connectionFor(businessId: number): Promise<Connection | null> {
  const found = await query<Connection>(
    "SELECT id,owner_id,location_name,encrypted_refresh_token FROM google_connections WHERE business_id=$1 AND status='active' AND encrypted_refresh_token IS NOT NULL",
    [businessId]
  );
  return found.rows[0] ?? null;
}

function clientFor(deps: GooglePostDeps): Client {
  return deps.client ?? googleBusinessClient({ config: googleBusinessConfig(deps.env ?? process.env)! });
}

async function accessToken(client: Client, connection: Connection, businessId: number) {
  return client.refreshAccessToken(decryptToken(connection.encrypted_refresh_token!, connection.owner_id, businessId));
}

type Reserved = { draftId: number; businessId: number; caption: string; imagePath: string; location: string; attempts: number; connection: Connection; token: string; imageUrl: string };

/** Take the next queued row, re-checking everything the owner could have changed since the click. */
async function reserve(mode: "draft" | "live", at: number, deps: GooglePostDeps): Promise<Reserved | Counted | null> {
  return transaction(async (c) => {
    const row = (await c.query(
      `SELECT g.*,b.owner_id,d.status AS draft_status,d.caption_text AS draft_caption,d.image_path AS draft_image
       FROM google_posts g JOIN draft_posts d ON d.id=g.draft_id JOIN businesses b ON b.id=g.business_id
       WHERE g.state='queued' AND (g.next_attempt_at IS NULL OR g.next_attempt_at<=$1)
       ORDER BY g.requested_at FOR UPDATE OF g SKIP LOCKED LIMIT 1`,
      [new Date(at)]
    )).rows[0];
    if (!row) return null;
    const draftId = Number(row.draft_id), businessId = Number(row.business_id);
    const fail = async (code: string) => { await settle(draftId, "queued", "error", at, code); return "failed" as const; };
    // Sharing or scheduling elsewhere is fine; editing, unapproving or skipping withdraws the request.
    if (!["approved", "shared", "scheduled", "published"].includes(row.draft_status)
      || row.draft_caption !== row.caption_text || row.draft_image !== row.image_path) return fail("draft_changed");
    if (!(await availableImage(row.image_path))) return fail("draft_unavailable");
    if (!(await entitlementsFor(row.owner_id)).limits.automaticPosting) return fail("plan_required");
    const connection = await connectionFor(businessId);
    if (!connection || connection.location_name !== row.location_name) return fail("not_connected");
    const token = newImageToken();
    const imageUrl = publicMediaUrl(token, "jpg", deps.env ?? process.env);
    if (!(await ensureDraftJpeg(row.image_path))) return fail("draft_unavailable");
    if (mode === "draft") { await settle(draftId, "queued", "drafted", at); return "drafted" as const; }
    if (!imageUrl) return fail("media_url_unavailable");
    await c.query(
      `UPDATE google_posts SET state='submitting',attempts=attempts+1,image_token_hash=$2,image_expires_at=$3,
         next_attempt_at=NULL,updated_at=$4 WHERE draft_id=$1`,
      [draftId, hashImageToken(token), new Date(at + LIVE_IMAGE_TTL_MS), new Date(at)]
    );
    return { draftId, businessId, caption: row.caption_text, imagePath: row.image_path, location: row.location_name, attempts: Number(row.attempts) + 1, connection, token, imageUrl };
  });
}

/** Nothing reached Google, so it is safe to wait and try again, within a bound. */
async function retryLater(post: Reserved, delayMs: number, at: number, code: string): Promise<Counted> {
  if (post.attempts >= MAX_SUBMIT_ATTEMPTS) { await settle(post.draftId, "submitting", "error", at, code); return "failed"; }
  const wait = Math.min(Math.max(delayMs, FIRST_POLL_MS), MAX_RETRY_WAIT_MS);
  await query(
    "UPDATE google_posts SET state='queued',image_token_hash=NULL,next_attempt_at=$2,updated_at=$3,error_code=$4 WHERE draft_id=$1 AND state='submitting'",
    [post.draftId, new Date(at + wait), new Date(at), code]
  );
  return "requeued";
}

async function send(post: Reserved, at: number, client: Client): Promise<Counted> {
  let token: string;
  try {
    token = await accessToken(client, post.connection, post.businessId);
  } catch (error) {
    log.warn("google_post_token_failed", { draftId: post.draftId, ...errorFields(error) });
    if (error instanceof GoogleApiError && error.code === "invalid_grant") {
      await markConnectionFailure({ id: post.connection.id, encryptedRefreshToken: post.connection.encrypted_refresh_token! }, "revoked", "access_revoked");
      await settle(post.draftId, "submitting", "error", at, "needs_reconnect");
      return "failed";
    }
    return retryLater(post, FIRST_POLL_MS, at, "retry_exhausted");
  }

  let created;
  try {
    created = await client.createLocalPost(token, post.location, { summary: post.caption, imageUrl: post.imageUrl });
  } catch (error) {
    const status = error instanceof GoogleApiError ? error.status : 0;
    const local = error instanceof GoogleApiError && status === 0 && error.code !== "network";
    log.warn("google_post_create_failed", { draftId: post.draftId, googleStatus: status, ...errorFields(error) });
    if (status === 429) return retryLater(post, (error as GoogleApiError).retryAfterMs, at, "rate_limited");
    if (status === 401 || status === 403) { await settle(post.draftId, "submitting", "error", at, "no_access"); return "failed"; }
    if (local || (status >= 400 && status < 500 && status !== 408)) { await settle(post.draftId, "submitting", "error", at, "refused"); return "failed"; }
    // A timeout, server error or unreadable answer: the post may exist. Never resend.
    await settle(post.draftId, "submitting", "unknown", at, "ambiguous");
    return "unknown";
  }

  await query(
    "UPDATE google_posts SET post_name=$2,search_url=$3,submitted_at=$4 WHERE draft_id=$1 AND state='submitting'",
    [post.draftId, created.name, created.searchUrl ?? null, new Date(at)]
  );
  if (created.state === "LIVE") { await settle(post.draftId, "submitting", "live", at); return "live"; }
  if (created.state === "REJECTED") { await settle(post.draftId, "submitting", "rejected", at); return "failed"; }
  await query(
    "UPDATE google_posts SET state='processing',next_attempt_at=$2,updated_at=$3 WHERE draft_id=$1 AND state='submitting'",
    [post.draftId, new Date(at + FIRST_POLL_MS), new Date(at)]
  );
  return "sent";
}

/** Read back one processing post, backing off from a minute up to an hour. */
async function poll(row: { draft_id: string; business_id: string; post_name: string; submitted_at: Date }, at: number, client: Client): Promise<Counted | null> {
  const draftId = Number(row.draft_id), businessId = Number(row.business_id);
  const age = at - new Date(row.submitted_at).getTime();
  let state: string | null = null, retryAfter = 0;
  const connection = await connectionFor(businessId);
  // A location switch or disconnect leaves the old post unreadable.
  if (connection && row.post_name.startsWith(`${connection.location_name}/`)) {
    try {
      state = (await client.getLocalPost(await accessToken(client, connection, businessId), row.post_name)).state;
    } catch (error) {
      retryAfter = error instanceof GoogleApiError ? error.retryAfterMs : 0;
      log.warn("google_post_poll_failed", { draftId, ...errorFields(error) });
      if (error instanceof GoogleApiError && error.code === "invalid_grant") {
        await markConnectionFailure({ id: connection.id, encryptedRefreshToken: connection.encrypted_refresh_token! }, "revoked", "access_revoked");
        return (await settle(draftId, "processing", "unknown", at, "needs_reconnect")) ? "unknown" : null;
      }
    }
  }
  if (state === "LIVE") return (await settle(draftId, "processing", "live", at)) ? "live" : null;
  if (state === "REJECTED") return (await settle(draftId, "processing", "rejected", at)) ? "failed" : null;
  if (age >= GOOGLE_POST_GIVE_UP_MS) return (await settle(draftId, "processing", "unknown", at, "not_confirmed")) ? "unknown" : null;
  const wait = Math.max(retryAfter, Math.min(Math.max(age, FIRST_POLL_MS), MAX_RETRY_WAIT_MS));
  await query("UPDATE google_posts SET next_attempt_at=$2 WHERE draft_id=$1 AND state='processing'", [draftId, new Date(at + wait)]);
  return null;
}

/** One worker pass: end stale and late rows, send what is queued, then read back what was sent. */
export async function googlePostTick(deps: GooglePostDeps = {}): Promise<GooglePostTickResult> {
  const env = deps.env ?? process.env;
  const mode = deps.mode ?? postingMode(env);
  const now = deps.now ?? Date.now;
  const result: GooglePostTickResult = { mode, sent: 0, live: 0, failed: 0, unknown: 0, requeued: 0, drafted: 0 };

  const stale = await query<{ draft_id: string }>(
    "SELECT draft_id FROM google_posts WHERE state='submitting' AND updated_at<$1",
    [new Date(now() - GOOGLE_POST_STALE_MS)]
  );
  for (const row of stale.rows) if (await settle(Number(row.draft_id), "submitting", "unknown", now(), "interrupted")) result.unknown += 1;
  // A request still queued because Google asked us to wait keeps that as its reason.
  const late = await query<{ draft_id: string; attempts: number; error_code: string | null }>(
    "SELECT draft_id,attempts,error_code FROM google_posts WHERE state='queued' AND requested_at<$1",
    [new Date(now() - GOOGLE_POST_LATE_MS)]
  );
  for (const row of late.rows) if (await settle(Number(row.draft_id), "queued", "error", now(), row.error_code ?? "late")) result.failed += 1;
  // With the gate off or Google unconfigured nothing polls, so age sent posts out here.
  if (mode !== "live" || !configured(env)) {
    const orphaned = await query<{ draft_id: string }>(
      "SELECT draft_id FROM google_posts WHERE state='processing' AND submitted_at<$1",
      [new Date(now() - GOOGLE_POST_GIVE_UP_MS)]
    );
    for (const row of orphaned.rows) if (await settle(Number(row.draft_id), "processing", "unknown", now(), "not_confirmed")) result.unknown += 1;
  }

  if (mode === "off" || !configured(env)) return result;
  const client = clientFor(deps);
  for (let i = 0; i < BATCH; i++) {
    const next = await reserve(mode, now(), deps);
    if (!next) break;
    const outcome = typeof next === "string" ? next : await send(next, now(), client);
    result[outcome] += 1;
    if (outcome === "requeued") break;
  }
  if (mode !== "live") return result;
  const due = await query<{ draft_id: string; business_id: string; post_name: string; submitted_at: Date }>(
    "SELECT draft_id,business_id,post_name,submitted_at FROM google_posts WHERE state='processing' AND next_attempt_at<=$1 ORDER BY next_attempt_at LIMIT $2",
    [new Date(now()), BATCH]
  );
  for (const row of due.rows) {
    const outcome = await poll(row, now(), client);
    if (outcome) result[outcome] += 1;
  }
  return result;
}
