import { expect, it, vi } from "vitest";
import { inspect } from "../scripts/client";

const credentials = { ADMIN_TOKEN: "a".repeat(32), TELEGRAM_BOT_TOKEN: "42:test_bot" };
const config = 'name = "test-worker"';

it("sends a test only to a matching HTTPS Worker without following redirects", async () => {
  const request = vi.fn(async () => Response.json({ sent: true }));
  await inspect("test-push", "https://test-worker.example.workers.dev", credentials, config, request);
  expect(request).toHaveBeenCalledWith(
    new URL("https://test-worker.example.workers.dev/admin/test-push?type=short"),
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + credentials.ADMIN_TOKEN },
    }),
  );
});

it.each([
  "http://test-worker.example.workers.dev",
  "https://wrong.example.workers.dev",
  "https://test-worker.example.workers.dev.example.org",
  "https://test-worker.example.workers.dev/status",
  undefined,
])("refuses to send credentials to %s", async (address) => {
  const request = vi.fn();
  await expect(inspect("test-push", address, credentials, config, request)).rejects.toThrow("HTTPS");
  expect(request).not.toHaveBeenCalled();
});

it("prints only a unique private chat ID", async () => {
  const message = (id: number, type = "private") => ({ message: { chat: { id, type }, text: "/start" } });
  const result = [message(1, "group"), message(2), message(2)];
  const request = async () => Response.json({ result });
  expect(await inspect("telegram-id", undefined, credentials, config, request)).toBe("Private chat ID: 2");
  result.push(message(3));
  await expect(inspect("telegram-id", undefined, credentials, config, request)).rejects.toThrow(
    "one private",
  );
});
