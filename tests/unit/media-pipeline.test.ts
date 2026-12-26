// Domain regressions bypass the boundary; test-authorization exercises real guards.
const boundary = require("../../lib/authorization");
boundary.ownerRoute = (handler: unknown) => handler;
boundary.currentOwner = () => "synthetic-owner";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { selectQuoteCandidates } from "../../lib/services/quoteSelector";
import { renderDraftImage } from "../../lib/services/imageRenderer";

// Media smoke (issue #41): select a quote from a synthetic review, render it,
// persist the image, and fetch it back through the web media route. No API key, no external network, no database.

const dbModule = require("../../lib/db");

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

async function main() {
  const mediaDir = mkdtempSync(join(tmpdir(), "praise-loop-media-"));
  const previousMediaRoot = process.env.MEDIA_ROOT;
  process.env.MEDIA_ROOT = mediaDir;

  dbModule.query = async (sql: string) => {
    if (sql.includes("FROM reviews")) {
      return {
        rows: [
          {
            id: 501,
            business_id: 7,
            rating: 5,
            text: "Amazing coffee and the friendliest staff in town",
            reviewed_at: new Date().toISOString()
          }
        ],
        rowCount: 1
      };
    }
    if (sql.startsWith("INSERT")) {
      return { rows: [{ id: 101 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };

  try {
    const [candidate] = await selectQuoteCandidates(7, 5);
    assert.deepEqual([candidate.draftPostId, candidate.reviewId], [101, 501]);
    const { publicPath } = await renderDraftImage({
      draftPostId: candidate.draftPostId, businessName: "Cafe Nova", quoteText: candidate.quoteText,
      brandHex: "#112233", secondaryBrandHex: "#334455", logoUrl: null, brandTone: "premium"
    });
    assert.match(publicPath, /^\/api\/media\/draft-101-[a-f0-9]{20}\.png$/);
    const filename = publicPath.split("/").pop()!;

    const renderedPath = join(mediaDir, filename);
    assert.ok(existsSync(renderedPath), "rendered image must persist to the media root");

    const mediaRoute = require("../../app/api/media/[name]/route");

    const okRes = await mediaRoute.GET(null, { params: Promise.resolve({ name: filename }) });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/png");
    const body = new Uint8Array(await okRes.arrayBuffer());
    assert.ok(body.length > 0, "image body must be non-empty");
    assert.deepEqual([...body.slice(0, 4)], PNG_MAGIC, "response must be a PNG");

    const missingRes = await mediaRoute.GET(null, { params: Promise.resolve({ name: "draft-999.png" }) });
    assert.equal(missingRes.status, 404);

    const traversalRes = await mediaRoute.GET(null, {
      params: Promise.resolve({ name: "..%2F..%2Fetc%2Fpasswd" })
    });
    assert.equal(traversalRes.status, 404);

    console.log("media pipeline smoke tests passed");
  } finally {
    if (previousMediaRoot === undefined) delete process.env.MEDIA_ROOT;
    else process.env.MEDIA_ROOT = previousMediaRoot;
    rmSync(mediaDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err));
  process.exitCode = 1;
});
