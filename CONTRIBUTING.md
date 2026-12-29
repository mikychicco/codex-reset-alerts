# Contributing

A useful bug report includes the wording, when the post appeared, the time zone, what each tracker reported and what alert you expected. A short invented example is usually enough. Please leave out tokens, topics, chat IDs and raw logs.

## Work locally

Use Node.js 24 and run `npm ci`. No account or deployment is needed for tests.

- `npm run demo` replays a fixed day.
- `npm test -- test/wording.test.ts` runs the focused language cases.
- `npm run format` applies the project style.
- `npm run check` checks formatting and types, runs tests and bundles the Worker locally.

For a new phrase, add one example that should trigger a reminder and a nearby example that should stay silent. For a delivery change, run the same poll twice with the in-memory store and check the number of messages.

Keep examples small. Don't commit exported feeds, generated settings or credentials. The [decision guide](docs/decisions.md) explains the timing and delivery rules. Use the [private reporting instructions](SECURITY.md) for security issues.
