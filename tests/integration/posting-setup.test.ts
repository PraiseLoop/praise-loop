import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { NextRequest } from "next/server";
import { databaseFixture } from "../support/db-fixture";
import { sessionHash } from "../../lib/auth-adapter";
import { setupBanner, setupState, type PostingSetup } from "../../lib/posting/postingSetup";
import { getPostingSetup } from "../../lib/services/postingSetup";

// The "is posting set up?" banner (#205) and the connected-state rule for direct
// Meta publishing (#234). With no Meta app configured, the banner must not ask
// the owner to connect anything: the share sheet is the pilot posting route.
const key = Buffer.alloc(32, 7).toString("base64");
const configuredEnv = {
  META_APP_ID: "synthetic-app",
  META_APP_SECRET: "synthetic-secret",
  META_REDIRECT_URI: "https://app.example.invalid/api/meta/callback",
  CREDENTIAL_ENCRYPTION_KEY: key
};
const env = { ...process.env, ...configuredEnv };
const noMeta = { configured: true, connection: null, target: null } as const;

const state = (input: {
  mode?: PostingSetup["mode"];
  meta?: typeof noMeta | {
    configured?: boolean;
    connection: "active" | "needs_reconnect" | null;
    target: { target: "instagram" | "facebook"; pageStatus: "active" | "needs_reconnect"; tasks: string[] } | null;
  };
}) => setupState({ mode: input.mode ?? "draft", meta: { configured: true, ...(input.meta ?? noMeta) } });

// State precedence: the gate, then deployment configuration, then connection and target.
assert.equal(state({ mode: "off", meta: { configured: false, connection: null, target: null } }), "off");
assert.equal(state({ meta: { configured: false, connection: null, target: null } }), "unavailable", "no Meta app means nothing to connect");
assert.equal(state({ meta: { configured: false, connection: "active", target: { target: "instagram", pageStatus: "active", tasks: ["CREATE_CONTENT"] } } }), "unavailable", "configuration wins over a saved connection");
assert.equal(state({ meta: { connection: "needs_reconnect", target: null } }), "needs_reconnect");
assert.equal(state({ meta: { connection: "active", target: null } }), "no_channel", "a connection without a target is still connected");

const metaReady = {
  connection: "active" as const,
  target: { target: "instagram" as const, pageStatus: "active" as const, tasks: ["CREATE_CONTENT"] }
};
assert.equal(state({ meta: metaReady }), "ready");
assert.equal(state({ meta: { ...metaReady, connection: null } }), "not_connected");
assert.equal(state({ meta: { ...metaReady, connection: "needs_reconnect" } }), "needs_reconnect");
assert.equal(state({ meta: { ...metaReady, target: { ...metaReady.target, pageStatus: "needs_reconnect" } } }), "needs_reconnect", "a Page flagged for reconnect holds posting");
assert.equal(state({ meta: { ...metaReady, target: { ...metaReady.target, tasks: ["ANALYZE"] } } }), "page_cannot_publish");

const make = (state: PostingSetup["state"], mode: PostingSetup["mode"] = "draft", provider: PostingSetup["provider"] = "meta"): PostingSetup =>
  ({ state, mode, provider, channelName: "Synthetic Co", channelService: "instagram" });
// Live and ready: nothing to say. Draft and ready: say plainly that it is a test.
assert.equal(setupBanner(make("ready", "live")), null);
const test = setupBanner(make("ready", "draft"))!;
assert.match(test.headline, /nothing is published/i); assert.match(test.detail, /test mode/i); assert.match(test.detail, /Synthetic Co/);
// Every problem state explains itself; an owner-fixable one links to Connections.
for (const state of ["not_connected", "needs_reconnect", "no_channel", "page_cannot_publish"] as const) {
  const banner = setupBanner(make(state))!;
  assert.equal(banner.tone, "warn", state); assert.ok(banner.headline && banner.detail, state); assert.equal(banner.link?.href, "/connections", state);
}
assert.match(setupBanner(make("not_connected"))!.headline, /Posting isn’t connected yet/);
assert.match(setupBanner(make("not_connected"))!.detail, /Instagram or Facebook/);
assert.match(setupBanner(make("needs_reconnect"))!.headline, /Instagram or Facebook needs to be reconnected/);
// The unconfigured banner points at the share sheet and asks for nothing.
const unavailable = setupBanner(make("unavailable"))!;
assert.equal(unavailable.tone, "info"); assert.equal(unavailable.link, null);
assert.match(unavailable.headline, /isn.t available yet/);
assert.match(unavailable.detail, /share sheet/);
assert.doesNotMatch(JSON.stringify(unavailable), /connect/i);
const off = setupBanner(make("off", "off"))!;
assert.equal(off.link, null, "the gate is not something the owner can change");
assert.deepEqual(off, unavailable, "the gate reads like an unconfigured deployment: the owner cannot turn posting on");
assert.doesNotMatch(JSON.stringify(off), /switched off|turned on|lined up/i);
assert.doesNotMatch(JSON.stringify(setupBanner(make("not_connected"))), /coming soon/i);

async function main() {
  await databaseFixture(async (c) => {
    const owner = "setup-owner", other = "setup-other";
    for (const o of [owner, other]) await c.query("INSERT INTO auth_users(id,email) VALUES($1,$2)", [o, `${o}@example.invalid`]);
    await c.query("INSERT INTO auth_sessions VALUES($1,$2,now()+interval '1 hour')", [sessionHash("setup-session"), owner]);
    await c.query("INSERT INTO auth_sessions VALUES($1,$2,now()+interval '1 hour')", [sessionHash("other-session"), other]);
    const business = Number((await c.query("INSERT INTO businesses(name,timezone,owner_id) VALUES('Synthetic','UTC',$1) RETURNING id", [owner])).rows[0].id);

    // Meta unconfigured fails closed to "unavailable" even with rows in the database.
    assert.equal((await getPostingSetup(owner, business, "draft", { ...env, META_APP_ID: "", META_APP_SECRET: "" })).state, "unavailable");
    assert.equal((await getPostingSetup(owner, business, "off", env)).state, "off", "the gate wins");
    assert.equal((await getPostingSetup(owner, business, "draft", env)).state, "not_connected", "no connection yet");

    const metaConn = Number((await c.query("INSERT INTO meta_connections(owner_id,status) VALUES($1,'active') RETURNING id", [owner])).rows[0].id);
    const connected = await getPostingSetup(owner, business, "draft", env);
    assert.equal(connected.state, "no_channel", "connected, nothing chosen");
    assert.equal(connected.provider, null);

    const metaPage = Number((await c.query("INSERT INTO meta_pages(connection_id,page_id,name,encrypted_page_token,instagram_business_account_id,tasks,status) VALUES($1,'page-1','Synthetic Meta','encrypted','ig-1',ARRAY['CREATE_CONTENT'],'active') RETURNING id", [metaConn])).rows[0].id);
    await c.query("INSERT INTO business_meta_targets(business_id,meta_page_id,target) VALUES($1,$2,'instagram')", [business, metaPage]);
    const meta = await getPostingSetup(owner, business, "draft", env);
    assert.deepEqual([meta.state, meta.provider, meta.channelName, meta.channelService], ["ready", "meta", "Synthetic Meta", "instagram"]);
    assert.equal((await getPostingSetup(other, business, "draft", env)).state, "not_connected", "a foreign owner never sees the target");

    await c.query("UPDATE meta_pages SET status='needs_reconnect' WHERE id=$1", [metaPage]);
    assert.equal((await getPostingSetup(owner, business, "draft", env)).state, "needs_reconnect");
    await c.query("UPDATE meta_pages SET status='active',tasks=ARRAY['ANALYZE'] WHERE id=$1", [metaPage]);
    assert.equal((await getPostingSetup(owner, business, "draft", env)).state, "page_cannot_publish");
    await c.query("UPDATE meta_connections SET status='needs_reconnect' WHERE id=$1", [metaConn]);
    assert.equal((await getPostingSetup(owner, business, "draft", env)).state, "needs_reconnect");

    // Through the real guard: the owner can read it, another owner gets a 404, and nothing secret is in the body.
    const route = require("../../app/api/businesses/[id]/posting-setup/route");
    const get = (session: string, id: number | string) => route.GET(
      new NextRequest(`https://app.example.invalid/api/businesses/${id}/posting-setup`, { headers: { cookie: `next-auth.session-token=${session}` } }),
      { params: Promise.resolve({ id: String(id) }) }
    );
    process.env.POSTING_MODE = "draft";
    process.env.META_APP_ID = configuredEnv.META_APP_ID;
    process.env.META_APP_SECRET = configuredEnv.META_APP_SECRET;
    process.env.META_REDIRECT_URI = configuredEnv.META_REDIRECT_URI;
    process.env.NEXTAUTH_URL = "https://app.example.invalid";
    process.env.CREDENTIAL_ENCRYPTION_KEY = key;
    const mine = await get("setup-session", business);
    assert.equal(mine.status, 200);
    const body = await mine.json();
    assert.deepEqual(Object.keys(body).sort(), ["channelName", "channelService", "mode", "provider", "state"]);
    assert.equal(body.state, "needs_reconnect"); assert.equal(body.mode, "draft"); assert.equal(body.provider, "meta");
    assert.equal((await get("other-session", business)).status, 404, "another owner's business is not found");
    assert.match(mine.headers.get("cache-control") ?? "", /no-store/);

    // A Meta-only owner with a connection but no target yet (review on #255): the
    // connection status is read on its own, not through the target join.
    await c.query("DELETE FROM business_meta_targets WHERE business_id=$1", [business]);
    assert.equal((await getPostingSetup(owner, business, "draft", env)).state, "needs_reconnect", "a flagged Meta connection without a target");
    await c.query("UPDATE meta_connections SET status='active' WHERE id=$1", [metaConn]);
    assert.equal((await getPostingSetup(owner, business, "draft", env)).state, "no_channel", "a working Meta connection without a target asks for the target");
    assert.equal((await getPostingSetup(other, business, "draft", env)).state, "not_connected", "another owner's connection never counts");
  });
  console.log("posting setup banner state, configuration, wording and route tests passed");
}
void main();
