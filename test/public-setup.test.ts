import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { expect, it } from "vitest";

const setup = fileURLToPath(new URL("../scripts/setup.mjs", import.meta.url));

it("creates isolated local settings without logging secrets or overwriting an existing installation", () => {
  const cwd = mkdtempSync(join(tmpdir(), "reset-alerts-"));
  const run = () =>
    spawnSync(process.execPath, [setup], {
      cwd,
      env: { ...process.env, TZ: "Asia/Tokyo" },
      encoding: "utf8",
    });
  try {
    const first = run();
    expect(first.status).toBe(0);
    const config = readFileSync(join(cwd, "wrangler.toml"), "utf8");
    expect(config).toMatch(/^name = "codex-reset-alerts-[0-9a-f]{8}"$/m);
    expect(config).toContain('TIME_ZONE = "Asia/Tokyo"');
    expect(config).not.toMatch(/^\s*(account_id|id)\s*=/m);
    const path = join(cwd, ".secrets.json");
    const saved = readFileSync(path, "utf8");
    const secrets = JSON.parse(saved);
    expect(Object.keys(secrets).sort()).toEqual(["ADMIN_TOKEN", "NTFY_TOPIC", "STATUS_TOKEN"]);
    const values = Object.values<string>(secrets);
    expect(new Set(values).size).toBe(3);
    for (const token of values) {
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      expect(first.stdout + first.stderr + config).not.toContain(token);
    }
    if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0);
    expect(run().status).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(saved);
    expect(readFileSync(join(cwd, "wrangler.toml"), "utf8")).toBe(config);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
