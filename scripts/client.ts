// Optional setup checks. Keep secrets out of command-line arguments and terminal output.
import { readFileSync } from "node:fs";

export class SetupError extends Error {}

interface Credentials {
  ADMIN_TOKEN: string;
  TELEGRAM_BOT_TOKEN?: string;
}

export async function inspect(
  command: string,
  address: string | undefined,
  secrets: Credentials,
  config: string,
  request: typeof fetch = fetch,
): Promise<string> {
  const options = { redirect: "error", signal: AbortSignal.timeout(10_000) } as const;

  if (command === "telegram-id") {
    const token = secrets.TELEGRAM_BOT_TOKEN;
    if (!token || !/^\d+:[\w-]+$/.test(token))
      throw new SetupError("Check TELEGRAM_BOT_TOKEN in .secrets.json.");
    const response = await request(`https://api.telegram.org/bot${token}/getUpdates`, options);
    if (!response.ok) throw new SetupError(`Telegram returned HTTP ${response.status}.`);
    type Update = { message?: { text?: string; chat?: { id: number; type: string } } };
    const { result } = (await response.json()) as { result: Update[] };
    const chats = new Set<number>();
    for (const { message } of result) {
      if (message?.text === "/start" && message.chat?.type === "private") chats.add(message.chat.id);
    }
    if (chats.size !== 1)
      throw new SetupError("Expected one private /start chat. Check that the bot is dedicated to you.");
    return `Private chat ID: ${[...chats][0]}`;
  }

  if (command !== "test-push") throw new SetupError("Unknown check.");
  const name = config.match(/^name\s*=\s*"([a-z0-9-]+)"/m)?.[1];
  const url = address && URL.canParse(address) ? new URL(address) : null;
  if (
    !name ||
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !url.hostname.startsWith(name + ".") ||
    !/^[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)
  ) {
    throw new SetupError("Use the HTTPS workers.dev address printed when you deployed this Worker.");
  }
  if (!secrets.ADMIN_TOKEN || secrets.ADMIN_TOKEN.length < 16)
    throw new SetupError("Check ADMIN_TOKEN in .secrets.json.");
  const response = await request(new URL("/admin/test-push?type=short", url), {
    ...options,
    method: "POST",
    headers: { authorization: "Bearer " + secrets.ADMIN_TOKEN },
  });
  if (!response.ok) throw new SetupError(`Worker returned HTTP ${response.status}.`);
  const { sent } = (await response.json()) as { sent: boolean };
  if (sent !== true) throw new SetupError("No channel accepted the test. Check the Worker secrets.");
  return "At least one channel accepted the test. Check your phone.";
}

export async function main([command, address]: string[]) {
  const config = readFileSync("wrangler.toml", "utf8");
  const secrets = JSON.parse(readFileSync(".secrets.json", "utf8"));
  console.log(await inspect(command, address, secrets, config));
}
