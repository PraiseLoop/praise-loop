import { readFileSync } from "node:fs";

/**
 * The environment `docker-compose.yml` gives one service, for a given set of `.env` values.
 * The e2e tests start the app with this, so a setting that compose forgets to pass to the
 * web app or the worker is missing in the test too (#339 was exactly that).
 */
export function composeEnv(service: string, values: Record<string, string>, file = "docker-compose.yml"): Record<string, string> {
  const lines = readFileSync(file, "utf8").split("\n");
  const start = lines.indexOf(`  ${service}:`);
  if (start < 0) throw new Error(`${file} has no service ${service}`);
  const next = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  const env: Record<string, string> = {};
  for (const line of lines.slice(start, next < 0 ? undefined : next)) {
    const entry = line.match(/^ {6}- ([A-Z0-9_]+)=(.*)$/);
    if (!entry) continue;
    env[entry[1]] = entry[2].replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name: string, fallback = "") => values[name] || fallback);
  }
  if (!Object.keys(env).length) throw new Error(`${file} sets no environment for ${service}`);
  return env;
}
