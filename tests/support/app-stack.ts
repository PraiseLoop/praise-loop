import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { composeEnv } from "./compose-env";

const freePort = () => new Promise<number>((done, reject) => {
  const socket = createServer().on("error", reject);
  socket.listen(0, "127.0.0.1", () => { const { port } = socket.address() as AddressInfo; socket.close(() => done(port)); });
});

/** The app refuses to give Meta a localhost image link, so the test site has a name. It never leaves this machine. */
export const TEST_HOST = "app.praiseloop.test";

let certificate: { key: Buffer; cert: Buffer } | undefined;
/** A throwaway certificate for the test site, made once per run. Callers trust this one instead of skipping the check. */
export function testCertificate() {
  if (certificate) return certificate;
  const folder = mkdtempSync(join(tmpdir(), "praise-e2e-cert-"));
  try {
    const key = join(folder, "key.pem"), cert = join(folder, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${TEST_HOST}`, "-addext", `subjectAltName=DNS:${TEST_HOST}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
    return certificate = { key: readFileSync(key), cert: readFileSync(cert) };
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

/** An https front door, like the tunnel in production: secure cookies and public image links need it. */
async function httpsProxy(port: number) {
  const server = createHttpsServer(testCertificate(), (incoming, outgoing) => {
    const upstream = httpRequest({ host: "127.0.0.1", port, path: incoming.url, method: incoming.method, headers: { ...incoming.headers, "x-forwarded-proto": "https" } }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers); response.pipe(outgoing);
    });
    upstream.on("error", () => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(); });
    incoming.pipe(upstream);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { base: `https://${TEST_HOST}:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }) };
}

/**
 * Runs the built web app and the real worker side by side. Each gets only what
 * docker-compose.yml passes to it, never this process's own environment. `settings`
 * plays the part of the `.env` file.
 */
export async function appStack(
  options: { databaseUrl: string; redisUrl: string; outsideUrl: string; settings: (base: string) => Record<string, string> },
  run: (base: string) => Promise<void>
) {
  const folder = mkdtempSync(join(tmpdir(), "praise-e2e-"));
  const port = await freePort();
  const proxy = await httpsProxy(port);
  const processes: { name: string; child: ChildProcess; output: string[] }[] = [];
  const values = { ...options.settings(proxy.base), NEXTAUTH_URL: proxy.base };

  const start = (name: "web" | "worker", args: string[]) => {
    const env = {
      ...composeEnv(name, values),
      // What the containers get from the image, the network and the shared volume.
      PATH: process.env.PATH, HOME: process.env.HOME,
      DATABASE_URL: options.databaseUrl, REDIS_URL: options.redisUrl, MEDIA_ROOT: join(folder, "media"),
      NEXT_TELEMETRY_DISABLED: "1", E2E_OUTSIDE_URL: options.outsideUrl,
      NODE_OPTIONS: `--require=${JSON.stringify(resolve("tests/support/route-outside-calls.cjs"))}`
    } as unknown as NodeJS.ProcessEnv;
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    const output: string[] = [];
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", chunk => output.push(String(chunk)));
    processes.push({ name, child, output });
    return child;
  };

  try {
    const web = start("web", ["node_modules/next/dist/bin/next", "start", "-p", String(port)]);
    for (let i = 0; ; i++) {
      if (web.exitCode !== null || i === 150) throw new Error("The web app did not start");
      if (await fetch(`http://127.0.0.1:${port}`).then(r => r.ok, () => false)) break;
      await sleep(200);
    }
    start("worker", ["-r", "ts-node/register", "worker/index.ts"]);
    await run(proxy.base);
    for (const { name, child } of processes) if (child.exitCode !== null) throw new Error(`The ${name} stopped during the test`);
  } catch (error) {
    for (const { name, output } of processes) console.error(`--- last ${name} output\n${output.join("").split("\n").slice(-40).join("\n")}`);
    throw error;
  } finally {
    await Promise.all(processes.map(({ child }) => child.exitCode !== null ? null : new Promise<void>(done => {
      const force = setTimeout(() => child.kill("SIGKILL"), 15_000);
      child.once("exit", () => { clearTimeout(force); done(); });
      child.kill("SIGTERM");
    })));
    await proxy.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
