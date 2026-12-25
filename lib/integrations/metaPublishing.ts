import { graphRequest, metaGraphClient, metaGraphConfig, MetaGraphError, type MetaGraphConfig } from "./metaGraph";
import type { PostStatusReceipt, SchedulePayload, ScheduleReceipt, SchedulerAdapter } from "./scheduler";

// Direct Instagram professional-account and Facebook Page publishing (#234).
// Feasibility is recorded in docs/integrations.md. The Graph client below makes
// real REST calls and is tested offline with an injected fetch. One supervised
// Facebook Page post ran live on 2026-12-24; Instagram has not. Advanced Access
// needs Meta App Review and Business Verification (#263 owner tasks). Without app credentials every live call still fails closed
// with MetaAccessNotApproved, and POSTING_MODE gates every submission.
export type MetaTarget = "instagram" | "facebook";

export type MetaPage = {
  id: string;
  name: string;
  /** Long-lived Page token. It has no time expiry but Meta can invalidate it. */
  accessToken: string;
  /** The linked Instagram professional account, when the Page has one. */
  instagramBusinessAccountId: string | null;
  /** Page tasks such as CREATE_CONTENT and MANAGE. Publishing needs one of those. */
  tasks: string[];
};

export type MetaPublishInput = {
  caption: string;
  /** Public, direct HTTPS URL. Meta fetches it with no session or signature. */
  imageUrl: string;
};

export type MetaPublishReceipt = ScheduleReceipt & { provider: "meta"; externalLink?: string | null };

// Instagram's published caption limit is 2,200 characters and 30 hashtags; a
// Facebook Page post allows 63,206 characters. Refuse instead of cutting a
// caption silently, so the owner sees why nothing was sent.
export const INSTAGRAM_CAPTION_LIMIT = 2200;
export const INSTAGRAM_HASHTAG_LIMIT = 30;
export const FACEBOOK_CAPTION_LIMIT = 63206;

export type MetaCaptionProblem = "caption_too_long" | "too_many_hashtags" | null;

export function metaCaptionProblem(target: MetaTarget, caption: string): MetaCaptionProblem {
  if (!caption.trim()) return "caption_too_long";
  if (target === "instagram") {
    // Spread by code point so an emoji counts once, like Meta's limit.
    if ([...caption].length > INSTAGRAM_CAPTION_LIMIT) return "caption_too_long";
    const hashtags = caption.match(/(^|\s)#[^\s#]+/g)?.length ?? 0;
    if (hashtags > INSTAGRAM_HASHTAG_LIMIT) return "too_many_hashtags";
  } else if (caption.length > FACEBOOK_CAPTION_LIMIT) {
    return "caption_too_long";
  }
  return null;
}

export class MetaAccessNotApproved extends Error {
  constructor() {
    super("Meta App Review and Business Verification are not complete; direct publishing is not available");
    this.name = "MetaAccessNotApproved";
  }
}

export class MetaAuthError extends Error {
  constructor() {
    super("Meta rejected the Page token; reconnect the Page and Instagram account");
    this.name = "MetaAuthError";
  }
}

export class MetaRateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super("Meta rate limit reached; wait before trying again");
    this.name = "MetaRateLimited";
  }
}

/** Meta refused the post before creating anything, so a retry is safe. */
export class MetaRejected extends Error {
  constructor(message: string) {
    super(`Meta rejected the post (${message}); nothing was posted`);
    this.name = "MetaRejected";
  }
}

/** The request may have been accepted. Never resubmit without checking. */
export class MetaAmbiguous extends Error {
  constructor(message: string) {
    super(`Meta outcome unknown (${message}); check the account before retrying`);
    this.name = "MetaAmbiguous";
  }
}

export type MetaContainerStatusCode = "in_progress" | "finished" | "published" | "error" | "expired";
export type MetaContainerStatusReceipt = {
  status: MetaContainerStatusCode;
  /** Present only once the container was published. */
  externalId: string | null;
  externalLink: string | null;
};

export interface MetaPublishingClient {
  /** Connect step: exchange a long-lived User token for the owner's Pages and linked Instagram accounts. */
  listPages(userAccessToken: string): Promise<MetaPage[]>;
  /**
   * Step 1 of the Instagram flow. Creating a container never publishes it, so a
   * retry after a lost response cannot create a second post.
   */
  createInstagramContainer(page: MetaPage, input: MetaPublishInput): Promise<{ containerId: string }>;
  /**
   * Step 2. Publishing the same container twice must never create a second post;
   * resume uses the recorded container id instead of a new container.
   */
  publishInstagramContainer(page: MetaPage, containerId: string): Promise<MetaPublishReceipt>;
  /** Read-only check used to resume after a crash between the two steps. */
  getContainerStatus(page: MetaPage, containerId: string): Promise<MetaContainerStatusReceipt>;
  /** Convenience for callers that want both steps in one call. */
  publishInstagramImage(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt>;
  publishPagePhoto(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt>;
  getPostStatus(externalId: string, page: MetaPage): Promise<PostStatusReceipt>;
}

export type FakeMetaFailure = "auth" | "rate_limit" | "rejected" | "ambiguous" | null;

type FakeMetaOptions = {
  pages?: MetaPage[];
  /** Make the next publish, and only that publish, fail in this way. */
  failure?: FakeMetaFailure;
  retryAfterMs?: number;
};

type FakeCall = { method: "listPages" | "instagram" | "facebook" | "status"; pageId: string | null };

function validPublishInput(input: MetaPublishInput): void {
  if (!input.caption.trim()) throw new MetaRejected("caption is required");
  let url: URL;
  try { url = new URL(input.imageUrl); } catch { throw new MetaRejected("image URL is required"); }
  if (url.protocol !== "https:") throw new MetaRejected("image URL must be public HTTPS");
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
    throw new MetaRejected("meta cannot fetch a local image URL");
  }
}

// Meta only lets a Page post when the connected user can create content there.
// The connection layer checks this too; the adapter must not rely on the UI.
// Older tokens report CREATE_CONTENT/MANAGE, newer Page settings report the
// PROFILE_PLUS_* names, so accept both.
export const META_CREATE_TASKS = new Set([
  "CREATE_CONTENT",
  "MANAGE",
  "PROFILE_PLUS_CREATE_CONTENT",
  "PROFILE_PLUS_FULL_CONTROL"
]);

function assertCanCreate(page: MetaPage): void {
  if (!page.tasks.some(task => META_CREATE_TASKS.has(task))) {
    throw new MetaRejected("the connected user cannot create content on this Page");
  }
}

// Graph object ids are digits (a Page post id appends one `_<digits>` part);
// anything else in a stored id is refused before any network call so it cannot
// alter the request path.
function graphId(id: string, label: string): string {
  if (!/^[0-9]{1,64}(?:_[0-9]{1,64})?$/.test(id)) throw new MetaRejected(`invalid ${label}`);
  return id;
}

// Meta's documented rate-limit codes: 4 (app), 17 (user), 32 (Page) and the
// business-use-case 80001/80002 from the publishing guide. The codes carry no
// wait, so the caller's bounded default applies unless a numeric Retry-After
// header said otherwise.
const META_RATE_LIMIT_CODES = new Set(["4", "17", "32", "80001", "80002"]);

/** Map a Graph failure onto the errors the posting state machine already handles. */
function publishError(error: unknown): Error {
  if (error instanceof MetaGraphError) {
    if (error.status === 429 || META_RATE_LIMIT_CODES.has(error.code)) {
      return new MetaRateLimited(error.retryAfterMs ?? 60_000);
    }
    if (error.code === "190") return new MetaAuthError();
    // A network failure, timeout, 5xx or a 2xx without the documented shape may
    // have been accepted; that is ambiguous, never a fake refusal.
    if (error.status === 0 || error.status >= 500 || error.code === "invalid_response") {
      return new MetaAmbiguous(error.code);
    }
    return new MetaRejected(error.code);
  }
  return error instanceof Error ? error : new MetaAmbiguous("unexpected");
}

type GraphMetaOptions = { config: MetaGraphConfig; fetchImpl?: typeof fetch; timeoutMs?: number };

/**
 * The live client against the documented REST endpoints, built for the #263
 * development-mode test and post-approval use. Automated tests inject a fetch;
 * the Page photo path also passed one live test on 2026-12-24. POST parameters — including the Page
 * token, caption and image URL — travel in the form body, never the URL.
 * Publish responses without the documented id, network failures, timeouts and
 * 5xx are ambiguous: the worker resumes an Instagram claim from its committed
 * container id and never resubmits a Facebook photo. Republishing the same
 * container must return the first post's id; that documented behaviour is
 * unconfirmed until a live Instagram test (#263), and nothing here assumes it silently.
 */
export class GraphMetaPublishingClient implements MetaPublishingClient {
  constructor(private readonly options: GraphMetaOptions) {}

  private async post<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`https://graph.facebook.com/${this.options.config.version}/${path}`);
    try {
      return await graphRequest<T>({ method: "POST", url, params, fetchImpl: this.options.fetchImpl, timeoutMs: this.options.timeoutMs });
    } catch (error) { throw publishError(error); }
  }

  private async read<T>(path: string, fields: string, token: string): Promise<T> {
    const url = new URL(`https://graph.facebook.com/${this.options.config.version}/${path}`);
    try {
      return await graphRequest<T>({ method: "GET", url, params: { fields, access_token: token }, fetchImpl: this.options.fetchImpl, timeoutMs: this.options.timeoutMs });
    } catch (error) { throw publishError(error); }
  }

  async listPages(userAccessToken: string): Promise<MetaPage[]> {
    if (!userAccessToken) throw new MetaAuthError();
    try {
      const accounts = await metaGraphClient({
        config: this.options.config, fetchImpl: this.options.fetchImpl, timeoutMs: this.options.timeoutMs
      }).listAccounts(userAccessToken);
      return accounts.map(account => ({
        id: account.pageId, name: account.name, accessToken: account.accessToken,
        instagramBusinessAccountId: account.instagramBusinessAccountId, tasks: account.tasks
      }));
    } catch (error) { throw publishError(error); }
  }

  async createInstagramContainer(page: MetaPage, input: MetaPublishInput): Promise<{ containerId: string }> {
    validPublishInput(input);
    assertCanCreate(page);
    if (!page.instagramBusinessAccountId) throw new MetaRejected("the Page has no linked Instagram professional account");
    const body = await this.post<{ id?: unknown }>(
      `${graphId(page.instagramBusinessAccountId, "Instagram account id")}/media`,
      { image_url: input.imageUrl, caption: input.caption, access_token: page.accessToken }
    );
    // A 2xx without a container id may still have created one; creating is safe
    // to retry because a container alone never publishes.
    if (typeof body.id !== "string" || !/^[0-9]{1,64}$/.test(body.id)) throw new MetaAmbiguous("no container id in the response");
    return { containerId: body.id };
  }

  async publishInstagramContainer(page: MetaPage, containerId: string): Promise<MetaPublishReceipt> {
    if (!page.instagramBusinessAccountId) throw new MetaRejected("the Page has no linked Instagram professional account");
    const body = await this.post<{ id?: unknown }>(
      `${graphId(page.instagramBusinessAccountId, "Instagram account id")}/media_publish`,
      { creation_id: graphId(containerId, "container id"), access_token: page.accessToken }
    );
    if (typeof body.id !== "string" || !/^[0-9]{1,64}$/.test(body.id)) throw new MetaAmbiguous("no media id in the response");
    return { provider: "meta", externalId: body.id, status: "published" };
  }

  async getContainerStatus(page: MetaPage, containerId: string): Promise<MetaContainerStatusReceipt> {
    const body = await this.read<{ status_code?: unknown }>(graphId(containerId, "container id"), "status_code", page.accessToken);
    const code = typeof body.status_code === "string" ? body.status_code.toUpperCase() : "";
    if (code === "IN_PROGRESS") return { status: "in_progress", externalId: null, externalLink: null };
    // status_code cannot distinguish an already-published container (it also
    // reads FINISHED, so "published" is never reported from a status read); the
    // worker's resume republishes the same container instead.
    if (code === "FINISHED") return { status: "finished", externalId: null, externalLink: null };
    if (code === "ERROR") return { status: "error", externalId: null, externalLink: null };
    if (code === "EXPIRED") return { status: "expired", externalId: null, externalLink: null };
    // An unrecognized value is treated as still processing rather than risking a publish.
    return { status: "in_progress", externalId: null, externalLink: null };
  }

  async publishInstagramImage(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt> {
    const { containerId } = await this.createInstagramContainer(page, input);
    return this.publishInstagramContainer(page, containerId);
  }

  async publishPagePhoto(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt> {
    validPublishInput(input);
    assertCanCreate(page);
    const body = await this.post<{ id?: unknown; post_id?: unknown }>(
      `${graphId(page.id, "Page id")}/photos`,
      { url: input.imageUrl, caption: input.caption, access_token: page.accessToken }
    );
    // `post_id` is the Page post itself and builds the permalink; a bare photo id
    // is a fallback receipt without an invented link.
    const postId = typeof body.post_id === "string" && /^[0-9]{1,64}_[0-9]{1,64}$/.test(body.post_id) ? body.post_id : null;
    const photoId = typeof body.id === "string" && /^[0-9]{1,64}$/.test(body.id) ? body.id : null;
    const externalId = postId ?? photoId;
    if (!externalId) throw new MetaAmbiguous("no post id in the response");
    return {
      provider: "meta", externalId, status: "published",
      externalLink: postId ? `https://www.facebook.com/${postId}` : null
    };
  }

  async getPostStatus(externalId: string, page: MetaPage): Promise<PostStatusReceipt> {
    // No production caller yet: the worker reconciles through the claim state
    // machine. Kept working for a future reconcile step. Instagram media and
    // Page posts name their permalink fields differently, so the Instagram read
    // falls back to the Page post fields on a field error.
    const id = graphId(externalId, "post id");
    try {
      const media = await this.read<{ permalink?: unknown }>(id, "permalink", page.accessToken);
      if (typeof media.permalink === "string" && media.permalink) {
        return { status: "published", externalLink: media.permalink, sentAt: null, errorMessage: null };
      }
    } catch (error) {
      if (!(error instanceof MetaRejected)) throw error;
    }
    const post = await this.read<{ permalink_url?: unknown; is_published?: unknown }>(id, "permalink_url,is_published", page.accessToken);
    return {
      status: post.is_published === false ? "unpublished" : "published",
      externalLink: typeof post.permalink_url === "string" && post.permalink_url ? post.permalink_url : null,
      sentAt: null,
      errorMessage: null
    };
  }
}

/**
 * The production client. Without app credentials every method fails closed with
 * `MetaAccessNotApproved`; configured, it builds the live Graph client above.
 * The POSTING_MODE gate, the owner's scheduled slot and the `automaticPosting`
 * plan limit still stand between this client and a real post.
 */
export function liveMetaClient(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: typeof fetch
): MetaPublishingClient {
  const config = metaGraphConfig(env);
  if (!config) {
    const unavailable = async (): Promise<never> => { throw new MetaAccessNotApproved(); };
    return {
      listPages: unavailable,
      createInstagramContainer: unavailable,
      publishInstagramContainer: unavailable,
      getContainerStatus: unavailable,
      publishInstagramImage: unavailable,
      publishPagePhoto: unavailable,
      getPostStatus: unavailable
    };
  }
  return new GraphMetaPublishingClient({ config, fetchImpl });
}

/** Explicit local/test fake. It never calls Meta and never logs content. */
export class FakeMetaPublishingClient implements MetaPublishingClient {
  readonly calls: FakeCall[] = [];
  private sequence = 0;
  private containerSequence = 0;
  private failure: FakeMetaFailure;
  private readonly containers = new Map<string, { externalId: string | null; externalLink: string | null }>();

  constructor(private readonly options: FakeMetaOptions = {}) {
    this.failure = options.failure ?? null;
  }

  private takeFailure(): FakeMetaFailure {
    const failure = this.failure;
    this.failure = null;
    return failure;
  }

  private assertAuth(page: MetaPage): void {
    if (!page.accessToken) throw new MetaAuthError();
    const failure = this.takeFailure();
    if (failure === "auth") throw new MetaAuthError();
    if (failure === "rate_limit") throw new MetaRateLimited(this.options.retryAfterMs ?? 60_000);
    if (failure === "rejected") throw new MetaRejected("synthetic rejection");
    if (failure === "ambiguous") throw new MetaAmbiguous("synthetic timeout");
  }

  async listPages(userAccessToken: string): Promise<MetaPage[]> {
    if (!userAccessToken || userAccessToken === "revoked") throw new MetaAuthError();
    this.calls.push({ method: "listPages", pageId: null });
    return this.options.pages ?? [];
  }

  async createInstagramContainer(page: MetaPage, input: MetaPublishInput): Promise<{ containerId: string }> {
    validPublishInput(input);
    assertCanCreate(page);
    if (!page.instagramBusinessAccountId) throw new MetaRejected("the Page has no linked Instagram professional account");
    this.assertAuth(page);
    this.containerSequence += 1;
    const containerId = `fake_container_${this.containerSequence}`;
    this.containers.set(containerId, { externalId: null, externalLink: null });
    return { containerId };
  }

  async publishInstagramContainer(page: MetaPage, containerId: string): Promise<MetaPublishReceipt> {
    const container = this.containers.get(containerId);
    if (!container) throw new MetaRejected("unknown Instagram container");
    // Publishing an already-published container returns the first post, never a
    // second one; the worker relies on this when resuming.
    if (container.externalId) return { provider: "meta", externalId: container.externalId, status: "published" };
    this.assertAuth(page);
    this.sequence += 1;
    container.externalId = `fake_ig_${this.sequence}`;
    this.calls.push({ method: "instagram", pageId: page.id });
    return { provider: "meta", externalId: container.externalId, status: "published" };
  }

  async getContainerStatus(_page: MetaPage, containerId: string): Promise<MetaContainerStatusReceipt> {
    const container = this.containers.get(containerId);
    if (!container) throw new MetaRejected("unknown Instagram container");
    return container.externalId
      ? { status: "published", externalId: container.externalId, externalLink: container.externalLink }
      : { status: "finished", externalId: null, externalLink: null };
  }

  async publishInstagramImage(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt> {
    const { containerId } = await this.createInstagramContainer(page, input);
    return this.publishInstagramContainer(page, containerId);
  }

  async publishPagePhoto(page: MetaPage, input: MetaPublishInput): Promise<MetaPublishReceipt> {
    validPublishInput(input);
    assertCanCreate(page);
    this.assertAuth(page);
    this.calls.push({ method: "facebook", pageId: page.id });
    this.sequence += 1;
    return { provider: "meta", externalId: `fake_fb_${this.sequence}`, status: "published" };
  }

  async getPostStatus(_externalId: string): Promise<PostStatusReceipt> {
    this.calls.push({ method: "status", pageId: null });
    return {
      status: "published",
      externalLink: null,
      sentAt: null,
      errorMessage: null
    };
  }
}

type MetaSchedulerOptions = {
  target: MetaTarget;
  page: MetaPage;
  client: MetaPublishingClient;
};

/**
 * The shared SchedulerAdapter shape, so the draft lifecycle and approval do not
 * care how a post is sent. The connection layer decides the target and the Page;
 * this adapter only translates a due post into one provider call.
 */
export class MetaSchedulerAdapter implements SchedulerAdapter {
  constructor(private readonly options: MetaSchedulerOptions) {}

  async submitPost(payload: SchedulePayload): Promise<MetaPublishReceipt> {
    const input = { caption: payload.captionText, imageUrl: payload.mediaUrl };
    return this.options.target === "instagram"
      ? this.options.client.publishInstagramImage(this.options.page, input)
      : this.options.client.publishPagePhoto(this.options.page, input);
  }

  async createInstagramContainer(input: MetaPublishInput): Promise<{ containerId: string }> {
    if (this.options.target !== "instagram") throw new MetaRejected("this target is not Instagram");
    return this.options.client.createInstagramContainer(this.options.page, input);
  }

  async publishInstagramContainer(containerId: string): Promise<MetaPublishReceipt> {
    if (this.options.target !== "instagram") throw new MetaRejected("this target is not Instagram");
    return this.options.client.publishInstagramContainer(this.options.page, containerId);
  }

  async getContainerStatus(containerId: string): Promise<MetaContainerStatusReceipt> {
    if (this.options.target !== "instagram") throw new MetaRejected("this target is not Instagram");
    return this.options.client.getContainerStatus(this.options.page, containerId);
  }

  async getPostStatus(externalId: string): Promise<PostStatusReceipt> {
    return this.options.client.getPostStatus(externalId, this.options.page);
  }
}
