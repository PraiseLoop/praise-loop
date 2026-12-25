import assert from "node:assert/strict";
import {
  FakeMetaPublishingClient,
  MetaAccessNotApproved,
  MetaAmbiguous,
  MetaAuthError,
  MetaRateLimited,
  MetaRejected,
  MetaSchedulerAdapter,
  liveMetaClient,
  type MetaPage
} from "../../lib/integrations/metaPublishing";

const PAGE: MetaPage = {
  id: "page-synthetic",
  name: "Synthetic Page",
  accessToken: "synthetic-page-token",
  instagramBusinessAccountId: "ig-synthetic",
  tasks: ["CREATE_CONTENT", "MANAGE"]
};
const INPUT = { caption: "Synthetic caption", imageUrl: "https://media.example.invalid/draft-token.jpg" };
const PAYLOAD = { draftPostId: 7, businessId: 3, captionText: INPUT.caption, mediaUrl: INPUT.imageUrl };

function rejection<T>(run: () => Promise<T>, type: new (...args: never[]) => Error): Promise<T> {
  return run().then(
    () => { throw new Error(`expected ${type.name}`); },
    error => { assert.ok(error instanceof type, `expected ${type.name}, got ${String(error)}`); return error as T; }
  );
}

async function main() {
  // Without app credentials the live client fails closed until Meta App Review
  // and Business Verification are complete. It must never look like a fake.
  const live = liveMetaClient({});
  await rejection(() => live.listPages("user-token"), MetaAccessNotApproved);
  await rejection(() => live.createInstagramContainer(PAGE, INPUT), MetaAccessNotApproved);
  await rejection(() => live.publishInstagramContainer(PAGE, "container"), MetaAccessNotApproved);
  await rejection(() => live.getContainerStatus(PAGE, "container"), MetaAccessNotApproved);
  await rejection(() => live.publishInstagramImage(PAGE, INPUT), MetaAccessNotApproved);
  await rejection(() => live.publishPagePhoto(PAGE, INPUT), MetaAccessNotApproved);
  await rejection(() => live.getPostStatus("post", PAGE), MetaAccessNotApproved);

  // Configured, the live client is the real Graph client. Tested offline with a
  // scripted fetch: exact endpoint URLs, form bodies and the error mapping the
  // posting state machine depends on. No test can reach Meta.
  const graphEnv = { META_APP_ID: "app-1", META_APP_SECRET: "secret-1", NEXTAUTH_URL: "https://dev.example.invalid" };
  const GRAPH_PAGE: MetaPage = {
    id: "1234567890123", name: "Synthetic Page", accessToken: "page-token-1",
    instagramBusinessAccountId: "17895678901234567", tasks: ["CREATE_CONTENT"]
  };
  const graphCalls: { url: string; method: string; body: string | null }[] = [];
  const graphResponses: Response[] = [];
  const graphFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    graphCalls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
    const response = graphResponses.shift();
    if (!response) throw new Error("network");
    return response;
  }) as typeof fetch;
  const graphResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const lastGraphCall = () => graphCalls[graphCalls.length - 1];
  const graphForm = () => new URLSearchParams(lastGraphCall().body ?? "");
  const graph = liveMetaClient(graphEnv, graphFetch);

  // Instagram: the token, caption and image URL travel in the POST body, never the URL.
  graphResponses.push(graphResponse(200, { id: "17901234567890123" }));
  const { containerId: graphContainerId } = await graph.createInstagramContainer(GRAPH_PAGE, INPUT);
  assert.equal(graphContainerId, "17901234567890123");
  assert.equal(lastGraphCall().url, "https://graph.facebook.com/v27.0/17895678901234567/media");
  assert.equal(lastGraphCall().method, "POST");
  assert.equal(graphForm().get("image_url"), INPUT.imageUrl);
  assert.equal(graphForm().get("caption"), INPUT.caption);
  assert.equal(graphForm().get("access_token"), "page-token-1");
  assert.ok(!lastGraphCall().url.includes("page-token-1"), "no token in the URL");

  // Container status: the documented states map, and an unknown value stays safe.
  graphResponses.push(graphResponse(200, { status_code: "IN_PROGRESS" }));
  assert.deepEqual(await graph.getContainerStatus(GRAPH_PAGE, graphContainerId), { status: "in_progress", externalId: null, externalLink: null });
  assert.equal(lastGraphCall().url.includes("17901234567890123?fields=status_code"), true);
  graphResponses.push(graphResponse(200, { status_code: "FINISHED" }));
  assert.equal((await graph.getContainerStatus(GRAPH_PAGE, graphContainerId)).status, "finished");
  graphResponses.push(graphResponse(200, { status_code: "EXPIRED" }));
  assert.equal((await graph.getContainerStatus(GRAPH_PAGE, graphContainerId)).status, "expired");
  graphResponses.push(graphResponse(200, { status_code: "UNRECOGNIZED" }));
  assert.equal((await graph.getContainerStatus(GRAPH_PAGE, graphContainerId)).status, "in_progress");

  // Publish: creation_id in the body, the media id in the receipt.
  graphResponses.push(graphResponse(200, { id: "17900011122233344" }));
  assert.deepEqual(await graph.publishInstagramContainer(GRAPH_PAGE, graphContainerId), {
    provider: "meta", externalId: "17900011122233344", status: "published"
  });
  assert.equal(lastGraphCall().url, "https://graph.facebook.com/v27.0/17895678901234567/media_publish");
  assert.equal(graphForm().get("creation_id"), graphContainerId);

  // Facebook Page photo: post_id builds the receipt and the permalink.
  graphResponses.push(graphResponse(200, { id: "123998877", post_id: "1234567890123_4567890" }));
  assert.deepEqual(await graph.publishPagePhoto(GRAPH_PAGE, INPUT), {
    provider: "meta", externalId: "1234567890123_4567890", status: "published",
    externalLink: "https://www.facebook.com/1234567890123_4567890"
  });
  assert.equal(lastGraphCall().url, "https://graph.facebook.com/v27.0/1234567890123/photos");
  assert.equal(graphForm().get("url"), INPUT.imageUrl);
  // Without post_id the photo id is the receipt and no link is invented.
  graphResponses.push(graphResponse(200, { id: "123998877" }));
  assert.deepEqual(await graph.publishPagePhoto(GRAPH_PAGE, INPUT), {
    provider: "meta", externalId: "123998877", status: "published", externalLink: null
  });

  // The error contract the posting state machine depends on.
  graphResponses.push(graphResponse(400, { error: { code: 190, message: "token expired" } }));
  await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaAuthError);
  graphResponses.push(graphResponse(400, { error: { code: 80002, error_subcode: 2207042 } }));
  assert.equal((await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaRateLimited) as unknown as MetaRateLimited).retryAfterMs, 60_000);
  graphResponses.push(graphResponse(429, { error: { code: 4, message: "rate limit" } }, { "retry-after": "30" }));
  assert.equal((await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaRateLimited) as unknown as MetaRateLimited).retryAfterMs, 30_000);
  graphResponses.push(graphResponse(500, { error: { code: 2, message: "transient" } }));
  await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaAmbiguous);
  graphResponses.push(graphResponse(400, { error: { code: 200, message: "permission denied" } }));
  await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaRejected);
  // A network failure is ambiguous, never a fake refusal.
  graphResponses.length = 0;
  await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaAmbiguous);
  // A 2xx without the documented id is ambiguous too.
  graphResponses.push(graphResponse(200, { ok: true }));
  await rejection(() => graph.publishPagePhoto(GRAPH_PAGE, INPUT), MetaAmbiguous);
  graphResponses.push(graphResponse(200, { ok: true }));
  await rejection(() => graph.createInstagramContainer(GRAPH_PAGE, INPUT), MetaAmbiguous);

  // A crafted id is refused before any network call.
  const graphCallsBefore = graphCalls.length;
  await rejection(() => graph.createInstagramContainer({ ...GRAPH_PAGE, instagramBusinessAccountId: "../me" }, INPUT), MetaRejected);
  assert.equal(graphCalls.length, graphCallsBefore, "no request for an invalid id");

  // Post status read-back: the Instagram permalink first, Page post fields as fallback.
  graphResponses.push(graphResponse(200, { permalink: "https://www.instagram.com/p/synthetic/" }));
  assert.deepEqual(await graph.getPostStatus("17900011122233344", GRAPH_PAGE), {
    status: "published", externalLink: "https://www.instagram.com/p/synthetic/", sentAt: null, errorMessage: null
  });
  graphResponses.push(graphResponse(400, { error: { code: 100, message: "Tried accessing nonexistant field: permalink" } }));
  graphResponses.push(graphResponse(200, { permalink_url: "https://www.facebook.com/1234567890123_4567890", is_published: true }));
  assert.deepEqual(await graph.getPostStatus("1234567890123_4567890", GRAPH_PAGE), {
    status: "published", externalLink: "https://www.facebook.com/1234567890123_4567890", sentAt: null, errorMessage: null
  });

  // listPages is the connect call through the shared Graph client.
  graphResponses.push(graphResponse(200, {
    data: [{
      id: "1234567890123", name: "Synthetic Page", access_token: "page-token-1",
      instagram_business_account: { id: "17895678901234567" }, tasks: ["CREATE_CONTENT"]
    }],
    paging: {}
  }));
  assert.deepEqual(await graph.listPages("user-token-1"), [GRAPH_PAGE]);

  // Connect step: the fake lists the Pages a long-lived User token can see, and
  // refuses a missing or revoked token the way Meta does.
  const connected = new FakeMetaPublishingClient({ pages: [PAGE] });
  assert.deepEqual(await connected.listPages("user-token"), [PAGE]);
  await rejection(() => connected.listPages(""), MetaAuthError);
  await rejection(() => connected.listPages("revoked"), MetaAuthError);

  // Instagram publish: JPEG-ready public image URL in, a Meta media id out.
  const instagram = new FakeMetaPublishingClient({ pages: [PAGE] });
  const igReceipt = await instagram.publishInstagramImage(PAGE, INPUT);
  assert.deepEqual(igReceipt, { provider: "meta", externalId: "fake_ig_1", status: "published" });
  assert.deepEqual(instagram.calls, [{ method: "instagram", pageId: PAGE.id }]);
  assert.equal(instagram.calls[0].pageId, PAGE.id, "the selected Page is the one published to");

  // The two-step flow is explicit for the worker: a container is created first
  // and publishing it twice returns the same post, never a second one.
  const twoStep = new FakeMetaPublishingClient();
  const { containerId } = await twoStep.createInstagramContainer(PAGE, INPUT);
  assert.match(containerId, /^fake_container_/);
  assert.deepEqual(twoStep.calls, [], "creating a container is not a post");
  assert.equal((await twoStep.getContainerStatus(PAGE, containerId)).status, "finished");
  const published = await twoStep.publishInstagramContainer(PAGE, containerId);
  assert.deepEqual(await twoStep.publishInstagramContainer(PAGE, containerId), published, "publishing is idempotent by container");
  assert.deepEqual(await twoStep.getContainerStatus(PAGE, containerId), {
    status: "published", externalId: published.externalId, externalLink: null
  });
  assert.deepEqual(twoStep.calls, [{ method: "instagram", pageId: PAGE.id }]);
  await rejection(() => twoStep.publishInstagramContainer(PAGE, "missing-container"), MetaRejected);

  // Facebook Page photo uses the same input and a Page post id.
  const facebook = new FakeMetaPublishingClient({ pages: [PAGE] });
  assert.deepEqual(await facebook.publishPagePhoto(PAGE, INPUT), {
    provider: "meta", externalId: "fake_fb_1", status: "published"
  });
  assert.deepEqual(facebook.calls, [{ method: "facebook", pageId: PAGE.id }]);

  // A Page without a linked Instagram account is refused before any call.
  const unlinked = new FakeMetaPublishingClient({ pages: [PAGE] });
  await rejection(
    () => unlinked.publishInstagramImage({ ...PAGE, instagramBusinessAccountId: null }, INPUT),
    MetaRejected
  );
  assert.deepEqual(unlinked.calls, []);

  // Input checks are local: nothing is sent for a missing caption or a URL Meta
  // could not fetch.
  const validation = new FakeMetaPublishingClient();
  await rejection(() => validation.publishInstagramImage(PAGE, { ...INPUT, caption: "  " }), MetaRejected);
  await rejection(() => validation.publishInstagramImage(PAGE, { ...INPUT, imageUrl: "http://media.example.invalid/a.jpg" }), MetaRejected);
  await rejection(() => validation.publishInstagramImage(PAGE, { ...INPUT, imageUrl: "https://localhost/a.jpg" }), MetaRejected);
  await rejection(() => validation.publishInstagramImage(PAGE, { ...INPUT, imageUrl: "not a url" }), MetaRejected);
  await rejection(() => validation.publishInstagramImage({ ...PAGE, tasks: [] }, INPUT), MetaRejected);
  assert.deepEqual(validation.calls, []);
  // Newer Page settings report the PROFILE_PLUS_* task names.
  await validation.publishInstagramImage({ ...PAGE, tasks: ["PROFILE_PLUS_CREATE_CONTENT"] }, INPUT);
  assert.equal(validation.calls.length, 1);

  // Provider failures are named, and the fake's one-shot failure does not repeat.
  const rejected = new FakeMetaPublishingClient({ failure: "rejected" });
  await rejection(() => rejected.publishInstagramImage(PAGE, INPUT), MetaRejected);
  assert.equal((await rejected.publishInstagramImage(PAGE, INPUT)).externalId, "fake_ig_1");

  const limited = new FakeMetaPublishingClient({ failure: "rate_limit", retryAfterMs: 12_000 });
  const limitedError = await rejection(() => limited.publishInstagramImage(PAGE, INPUT), MetaRateLimited);
  assert.equal((limitedError as unknown as MetaRateLimited).retryAfterMs, 12_000);

  const ambiguous = new FakeMetaPublishingClient({ failure: "ambiguous" });
  await rejection(() => ambiguous.publishInstagramImage(PAGE, INPUT), MetaAmbiguous);
  assert.deepEqual(ambiguous.calls, [], "an ambiguous call records no accepted post");

  const auth = new FakeMetaPublishingClient({ failure: "auth" });
  await rejection(() => auth.publishPagePhoto(PAGE, INPUT), MetaAuthError);

  // The fake does not deduplicate: a caller that retries after an ambiguous
  // outcome can create two posts. The posting state machine must mark the first
  // attempt unknown and never resubmit it.
  const noDedupe = new FakeMetaPublishingClient();
  const first = await noDedupe.publishInstagramImage(PAGE, INPUT);
  const second = await noDedupe.publishInstagramImage(PAGE, INPUT);
  assert.notEqual(first.externalId, second.externalId);

  // The adapter is the shared SchedulerAdapter shape, so approval/draft code does
  // not need to know how a post is sent.
  const igAdapter = new MetaSchedulerAdapter({ target: "instagram", page: PAGE, client: new FakeMetaPublishingClient() });
  const igPost = await igAdapter.submitPost(PAYLOAD);
  assert.equal(igPost.provider, "meta");
  assert.match(igPost.externalId, /^fake_ig_/);
  assert.equal((await igAdapter.getPostStatus(igPost.externalId)).status, "published");

  const fbCalls = new FakeMetaPublishingClient();
  const fbAdapter = new MetaSchedulerAdapter({ target: "facebook", page: PAGE, client: fbCalls });
  const fbPost = await fbAdapter.submitPost(PAYLOAD);
  assert.equal(fbPost.provider, "meta");
  assert.match(fbPost.externalId, /^fake_fb_/);
  assert.deepEqual(fbCalls.calls, [{ method: "facebook", pageId: PAGE.id }]);

  // A live adapter cannot publish without access.
  const liveAdapter = new MetaSchedulerAdapter({ target: "instagram", page: PAGE, client: liveMetaClient({}) });
  await rejection(() => liveAdapter.submitPost(PAYLOAD), MetaAccessNotApproved);

  console.log("Meta publishing fake adapter, live Graph client and scheduler contract tests passed");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
