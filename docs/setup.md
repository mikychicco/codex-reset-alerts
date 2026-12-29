# Self-hosting

Start with Node.js 24, npm and a Cloudflare account that can create a Worker and a KV namespace. For the offline demo, you only need Node.js and the installed dependencies.

## Create local settings

From the repository root, run `npm ci` if you haven't installed dependencies yet, then run the setup command.

```sh
npm run setup
```

Setup works offline. It picks a unique Worker name, reads your system time zone and creates two files that Git ignores.

| File            | Contents                                                                    |
| --------------- | --------------------------------------------------------------------------- |
| `wrangler.toml` | A copy of the [template](../wrangler.example.toml) with your local settings |
| `.secrets.json` | A random ntfy topic, a read-only status token and a separate admin token    |

If either file exists, setup stops. Edit the existing files to change your settings. Keep a private backup. A new copy of the repository will not include them.

## Choose a channel

### ntfy

Install [ntfy](https://ntfy.sh/), open **Subscribe to topic**, and paste the value of `NTFY_TOPIC` from `.secrets.json`. The default server is `https://ntfy.sh`. Anyone who knows the topic can read or publish messages, so [treat the name as a password](https://docs.ntfy.sh/publish/).

### Telegram

1. Create a dedicated bot with [BotFather](https://t.me/BotFather). Start a private chat with it and send `/start`.
2. Add `TELEGRAM_BOT_TOKEN` to `.secrets.json` as a JSON string. Keep both generated access tokens. Remove `NTFY_TOPIC` before the first deployment if you only want Telegram.
3. Run `npm run telegram-id`. This calls [getUpdates](https://core.telegram.org/bots/api#getupdates) on your bot and prints the chat ID only if exactly one private chat has sent `/start`. Use a new bot without a webhook.
4. Add the ID under `TELEGRAM_CHAT_ID` as a quoted string. Enable both channels by keeping all five keys. One successful delivery prevents the next poll from sending the same alert again.

## Deploy

Check the generated name and account. Wrangler will create or update the Worker with that name.

```sh
npx wrangler login
npx wrangler whoami
npm run deploy
```

Wrangler [provisions the KV namespace](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning) on the first deploy. It may add an ID to the local configuration. The deploy command uploads the keys from `.secrets.json` using [Cloudflare secrets](https://developers.cloudflare.com/workers/configuration/secrets/#via-the-dashboard). No OpenAI credentials are involved.

The schedule runs once per minute. Check the [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [KV limits](https://developers.cloudflare.com/kv/platform/limits/) for your account. Other applications can share the same quotas.

## Test delivery

Paste your own HTTPS Worker address from the deploy output. This sends a real notification marked TEST. The command reads the admin token from disk so the token stays out of the URL and shell history.

```sh
npm run test-push -- https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev
```

A successful response means at least one provider accepted the message. Check the phone too. With two channels, look for `partial push failure` in Worker logs if only one receives it.

## Controls

Each protected route requires an `Authorization: Bearer <token>` header. Keep admin credentials separate from status access.

| Method and route        | Secret         | Effect                                                                  |
| ----------------------- | -------------- | ----------------------------------------------------------------------- |
| `GET /`                 | None           | Project and data credits                                                |
| `GET /status`           | `STATUS_TOKEN` | Read health, current classifications, recent decisions and write counts |
| `POST /admin/test-push` | `ADMIN_TOKEN`  | Send a test, including while paused                                     |
| `POST /admin/poll`      | `ADMIN_TOKEN`  | Run a poll with real delivery enabled unless paused                     |

For a sample alert, add `?type=short`, `window`, `banked`, `landed`, `conflict` or `heartbeat` to the test route. Avoid overlapping a manual poll with the scheduled run.

Edit `[vars]` in your local `wrangler.toml` and redeploy to change defaults.

| Setting                     | Default              | Meaning                                                                                            |
| --------------------------- | -------------------- | -------------------------------------------------------------------------------------------------- |
| `TIME_ZONE`                 | System zone at setup | IANA zone for reminders, quiet hours and the daily check-in                                        |
| `QUIET_START` / `QUIET_END` | `00:00` / `08:00`    | Equal values disable quiet hours. Urgent resets, service warnings and recoveries can still arrive. |
| `HEARTBEAT_AT`              | `09:00`              | Daily health message starting on day two                                                           |
| `VAGUE_LEAD_HOURS`          | `4`                  | How early a “by” window opens                                                                      |
| `SHORT_FUSE_HOURS`          | `4`                  | When a reminder becomes urgent                                                                     |
| `PAUSED`                    | `false`              | Set to `"true"` to stop scheduled fetching and delivery                                            |

You can also put a JSON object such as `{"paused":true}` in the KV key `config`. Supported keys are `paused`, `quietStart`, `quietEnd` and `heartbeatAt`. These values take precedence over the file. Delete the key to restore the file defaults. A failed settings read skips the poll. Status and manual polling return HTTP 503 until the settings are readable again.

## Change or remove the installation

If a secret changes, update the local file and redeploy. Omitting a previously uploaded key leaves it in place. To disable ntfy, for example, remove the local key and run `npx wrangler secret delete NTFY_TOPIC` for your Worker. For Telegram, remove both bot keys.

To stop all polling, remove the Cron Trigger in Cloudflare. To retire the installation, delete that Worker and its dedicated KV namespace after checking their names. Revoke the bot token with BotFather if you no longer need it.
