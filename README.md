# Codex Reset Alerts

Get a Telegram or ntfy reminder before an announced Codex usage reset. See the estimated window in your time zone and how long you have to use your remaining quota.

[![CI](https://github.com/mikychicco/codex-reset-alerts/actions/workflows/ci.yml/badge.svg)](https://github.com/mikychicco/codex-reset-alerts/actions/workflows/ci.yml) · [Run the demo](#try-it-offline) · [Self-host](docs/setup.md) · [How it works](docs/decisions.md) · [MIT](LICENSE)

When an announcement says **“by 4 pm Pacific”**, the reset could arrive earlier. The default rule opens a four-hour window before that deadline. Here's what a reminder looks like in Rome in December.

![Example timeline for 19 December. At 17:05 CET there are 3 hours and 55 minutes until the estimated start at 21:00. The announced target is 01:00 on Sunday.](docs/alert-window.svg)

The service runs in your Cloudflare account. It reads [codex-reset.com](https://codex-reset.com/) and [DidReset](https://didreset.com/codex) and never needs an OpenAI login or API key. It cannot see your quota or confirm a reset for your account.

## Try it offline

With Node.js 24 and npm installed, replay the example above. No cloud account, credentials or phone required.

```sh
git clone https://github.com/mikychicco/codex-reset-alerts.git
cd codex-reset-alerts
npm ci
npm run demo
```

The demo passes [adapted tracker data](test/fixtures/README.md) through the same code that decides which notifications to send. All times below are local to the example.

| Time  | Decision | Reason                                                 |
| ----- | -------- | ------------------------------------------------------ |
| 07:30 | Hold     | Quiet hours are still in effect.                       |
| 08:00 | Send     | The first reminder can go out.                         |
| 16:00 | Hold     | Nothing has changed since the last alert.              |
| 17:05 | Send     | Less than four hours remain until the estimated start. |
| 23:00 | Send     | A tracker has reported the reset.                      |

## Run your own

1. Run `npm run setup`. It creates a local Worker configuration using your time zone and generates separate credentials in `.secrets.json`.
2. Subscribe to the generated `NTFY_TOPIC` in [ntfy](https://ntfy.sh/), or [configure Telegram](docs/setup.md#telegram) before deployment. Keep the topic private.
3. Run `npx wrangler login`, check the selected Cloudflare account with `npx wrangler whoami`, then run `npm run deploy`.

The [setup guide](docs/setup.md) covers the first test notification, quiet hours, pausing and removing the service. Only the deploy command publishes a Worker. GitHub Actions runs offline checks and a dry build.

<details>
<summary>Example Telegram or ntfy message</summary>

```text
Reset soon · From 21:00 CET (3h 55m left)
Estimated start. The announced target is Sun 01:00 CET. Check your remaining quota in Codex.
codex-reset (reset) + didreset silent · medium confidence
codex-reset.com | didreset.com/codex | x.com/thsottiaux
```

</details>

## Which announcements count?

A scheduled reset replenishes quota automatically. A **banked reset** waits for you to redeem it. The service sends a different message for each. If the trackers disagree on the type or timing, it flags the disagreement.

The parser checks for cancellations, single-plan restrictions and hedged language. A firm announcement that names only a day gets a “No exact time” label. These rules read English posts and can miss unusual wording. Both trackers can also miss the same announcement.

The [decision guide](docs/decisions.md) follows one post from the source feeds to the phone, including the trade-off between missed and duplicate alerts. To run the checks yourself, use `npm run check`.

## Sources and license

Data from [codex-reset.com](https://codex-reset.com/) and [DidReset](https://didreset.com/codex). See the [source credits and fixture changes](test/fixtures/README.md) for reuse terms.

For changes and bug reports, see [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md).

The code is available under the [MIT license](LICENSE). This is an independent project with no affiliation with OpenAI or the trackers.
