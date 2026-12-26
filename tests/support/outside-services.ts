import { createServer, type IncomingMessage } from "node:http";
import { get as httpsGet } from "node:https";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { TEST_HOST, testCertificate } from "./app-stack";

export const SYNTHETIC_META = {
  appId: "100000000000001", appSecret: "synthetic-meta-secret", code: "synthetic-meta-code",
  pageId: "200000000000002", pageName: "Synthetic Café Page", pageToken: "synthetic-page-token"
};
export type PublishedPost = { postId: string; caption: string; imageUrl: string; image: { format?: string; width?: number; height?: number } };

const read = async (stream: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

/** Fetches like Meta does: no cookies, over the public https address. */
export function fetchPublicly(url: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const { hostname, port, pathname, search } = new URL(url);
    if (hostname !== TEST_HOST) return reject(new Error(`not the test site: ${hostname}`));
    httpsGet({ host: "127.0.0.1", port, path: pathname + search, headers: { host: `${hostname}:${port}` }, servername: hostname, ca: testCertificate().cert }, response => {
      read(response).then(body => resolve({ status: response.statusCode ?? 0, body }), reject);
    }).on("error", reject);
  });
}

/** Local stand-ins for Resend, OpenAI and the Meta Graph API. Any other call is recorded and refused. */
export async function outsideServices() {
  const emails: { to: string; subject: string; text: string }[] = [];
  const posts: PublishedPost[] = [];
  const unexpected: string[] = [];
  let captions = 0;

  const answer = async (host: string, path: string, params: URLSearchParams, method: string, body: Buffer): Promise<[number, unknown]> => {
    if (host === "api.resend.com" && path === "/emails" && method === "POST") {
      const message = JSON.parse(body.toString()) as { to: string | string[]; subject: string; text: string };
      emails.push({ to: String(message.to), subject: message.subject, text: message.text });
      return [200, { id: `synthetic-email-${emails.length}` }];
    }
    if (host === "api.openai.com" && path === "/v1/responses" && method === "POST") {
      captions++;
      const text = JSON.stringify({
        friendly: `Synthetic friendly caption ${captions}.`, premium: `Synthetic premium caption ${captions}.`, playful: `Synthetic playful caption ${captions}.`
      });
      return [200, { output: [{ type: "message", content: [{ type: "output_text", text }] }] }];
    }
    if (host === "graph.facebook.com") {
      const refused: [number, unknown] = [400, { error: { type: "OAuthException", code: 190 } }];
      if (path.endsWith("/oauth/access_token")) {
        if (params.get("client_id") !== SYNTHETIC_META.appId || params.get("client_secret") !== SYNTHETIC_META.appSecret) return refused;
        if (params.get("code") === SYNTHETIC_META.code) return [200, { access_token: "synthetic-short-token" }];
        if (params.get("fb_exchange_token") === "synthetic-short-token") return [200, { access_token: "synthetic-long-token" }];
        return refused;
      }
      if (path.endsWith("/me/accounts")) {
        if (params.get("access_token") !== "synthetic-long-token") return refused;
        return [200, { data: [{ id: SYNTHETIC_META.pageId, name: SYNTHETIC_META.pageName, access_token: SYNTHETIC_META.pageToken, tasks: ["CREATE_CONTENT", "MANAGE"] }] }];
      }
      if (path.endsWith(`/${SYNTHETIC_META.pageId}/photos`) && method === "POST") {
        const form = new URLSearchParams(body.toString());
        if (form.get("access_token") !== SYNTHETIC_META.pageToken) return refused;
        const imageUrl = form.get("url") ?? "";
        const download = await fetchPublicly(imageUrl);
        if (download.status !== 200) return [400, { error: { code: 324 } }];
        const { format, width, height } = await sharp(download.body).metadata();
        const postId = `${SYNTHETIC_META.pageId}_${300 + posts.length}`;
        posts.push({ postId, caption: form.get("caption") ?? "", imageUrl, image: { format, width, height } });
        return [200, { id: String(400 + posts.length), post_id: postId }];
      }
    }
    unexpected.push(`${method} ${host}${path}`);
    return [502, { error: "no stand-in for this call" }];
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://stand-in");
    const [, host, ...rest] = url.pathname.split("/");
    let result: [number, unknown];
    try {
      result = await answer(host, `/${rest.join("/")}`, url.searchParams, request.method ?? "GET", await read(request));
    } catch (error) {
      unexpected.push(`${request.method} ${host}: ${error instanceof Error ? error.message : "failed"}`);
      result = [500, { error: "stand-in failed" }];
    }
    response.writeHead(result[0], { "content-type": "application/json" }).end(JSON.stringify(result[1]));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, emails, posts, unexpected,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); })
  };
}
