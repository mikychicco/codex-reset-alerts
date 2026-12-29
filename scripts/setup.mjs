// Local setup only. Deploying is a separate, explicit step.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const token = () => randomBytes(32).toString("hex");
const config = "wrangler.toml";
const secrets = ".secrets.json";

if (existsSync(config) || existsSync(secrets)) {
  console.error(
    "Local settings already exist. Keep them, or move both wrangler.toml and .secrets.json before starting over.",
  );
  process.exitCode = 1;
} else {
  const name = "codex-reset-alerts-" + randomBytes(4).toString("hex");
  const template = readFileSync(new URL("../wrangler.example.toml", import.meta.url), "utf8");
  const local = template
    .replace('name = "codex-reset-alerts"', `name = "${name}"`)
    .replace('TIME_ZONE = "UTC"', `TIME_ZONE = ${JSON.stringify(zone)}`);
  const credentials = { NTFY_TOPIC: token(), STATUS_TOKEN: token(), ADMIN_TOKEN: token() };
  const exclusive = { flag: "wx", mode: 0o600 };
  writeFileSync(secrets, JSON.stringify(credentials, null, 2) + "\n", exclusive);
  writeFileSync(config, local, exclusive);
  console.log(`Prepared ${name} in ${zone}. No network requests were made.`);
  console.log("Subscribe to the NTFY_TOPIC from .secrets.json in the ntfy app, or configure Telegram.");
  console.log("Keep .secrets.json private. Review wrangler.toml before running npm run deploy.");
}
