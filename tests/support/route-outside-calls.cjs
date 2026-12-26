// Preloaded into the real web and worker processes by the e2e tests (#345).
// Every `fetch` to another host goes to the test's local stand-in instead, with the
// original host as the first path segment. Nothing the app fetches leaves the machine.
const target = globalThis.process.env.E2E_OUTSIDE_URL;
if (!target) throw new Error("E2E_OUTSIDE_URL is not set");
const realFetch = globalThis.fetch;
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

globalThis.fetch = async (input, init) => {
  const request = new globalThis.Request(input, init);
  const url = new globalThis.URL(request.url);
  if (LOCAL.has(url.hostname)) return realFetch(input, init);
  const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
  return realFetch(`${target}/${url.hostname}${url.pathname}${url.search}`, {
    method: request.method, headers: request.headers, body, signal: request.signal
  });
};
