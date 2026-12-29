# Security

Please [report a security issue privately](https://github.com/mikychicco/codex-reset-alerts/security/advisories/new). Include the affected revision and steps to reproduce it with dummy values. Keep tokens, chat IDs, topic names, deployment URLs and raw logs out of public issues.

## Running an instance

- Use separate, random tokens for status and administration. Keep them out of URLs. The Worker accepts them in the Authorization header.
- Treat the ntfy topic as a secret. Anyone with the topic name on the public server can send or read messages.
- Keep `.secrets.json` and `wrangler.toml` local. If a credential is exposed, rotate it at the provider, update your local file and redeploy. For an exposed topic, switch to a new random name and resubscribe.
- Run a dedicated Telegram bot and grant it only the access it needs. Review the Worker name and Cloudflare account before deploying.

The current development line is `main`. The Worker uses public announcements and does not connect to your OpenAI account.
