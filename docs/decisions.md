# From an announcement to a reminder

Consider “Reset tomorrow by 4 pm Pacific.” A tracker can first see the announcement today and mark the reset as complete tomorrow. Those two timestamps answer different questions.

## 1. Find the original day

[Fetchers](../src/fetchers.ts) read [codex-reset.com](https://codex-reset.com/developers) and [DidReset](https://didreset.com/api-docs) once per scheduled poll. If the DidReset JSON request fails, the Worker tries its CSV export. HTTP 429 pauses the affected source according to `Retry-After`, with a five-minute fallback for a missing or invalid delay.

The [adapters](../src/sources) preserve the post ID so the classifier can group reports. When available, the timestamp encoded in that ID anchors words such as “tomorrow.” The separate observation time is evidence for completion. An observation linked to an older announcement can close a newer one only when the two point to the same Pacific reset date.

## 2. Bound the estimate

The [parser](../src/parse.ts) reads English timing phrases in context. A post that says an outage will end at 4 pm provides no reset time. An explicit cancellation takes precedence over a tracker summary that still suggests a reset.

| Example                 | Earliest estimate | Target                      |
| ----------------------- | ----------------- | --------------------------- |
| At 4 pm                 | 4 pm              | 4 pm                        |
| Around 4 pm             | 3 pm              | 4 pm                        |
| By 4 pm                 | Noon              | 4 pm                        |
| Tomorrow, no clock time | 8 am Pacific      | End of that Pacific day     |
| Within two hours        | Publication time  | Two hours after publication |

These are scheduling assumptions. The estimate never precedes the post. Times without a zone default to Pacific time. The configured display zone affects messages, quiet hours and the heartbeat. Reset dates still use Pacific time, so moving a reminder across local midnight doesn't create another event.

## 3. Decide what to send

The [classifier](../src/classify.ts) considers announcements from the last 72 hours. Matching reports from both sources give the highest confidence. One source can be enough when the wording gives a time or duration and the other source doesn't contradict it.

With no clock time, a firm, dated announcement can still trigger a low-confidence reminder if codex-reset.com identifies it as upcoming. A banked reset, a restriction to one plan, a cancellation or a tentative suggestion cannot trigger a global quota reminder. Two trackers may be reporting the same underlying post.

The [decision rules](../src/decide.ts) remember outgoing alerts for 72 hours. An unchanged event stays quiet. An estimate that moves by more than five minutes can cause one update. Crossing the four-hour threshold can trigger an urgent reminder during quiet hours. Banked reminders have a separate 12-hour cooldown.

A later completion or the passing of a deadline ends reminders. The latter gets a **Reset window closed** message, since there's no independent confirmation. A closing message requires a previous reminder record.

## 4. Handle a failed send

The [poll loop](../src/poll.ts) selects up to five messages, urgent ones first. It saves the selected batch to one Workers KV key before sending. If the write fails, the next poll can reconsider the batch.

If any channel accepts a message, the record stays in place. If all channels fail, the Worker tries to clear the reservation. It spaces the two writes in that poll to respect the [per-key write limit](https://developers.cloudflare.com/kv/platform/limits/). An outage or an exhausted write budget can still prevent that final write. That can suppress a retry, or allow a closing message after a missed reminder.

This is best-effort delivery. Concurrent pollers can see different KV state. Run one schedule per namespace and avoid manual polls during scheduled runs.

## Check the behavior

Run `npm test -- test/replay.test.ts` to reproduce the five-minute polling sequence and the broader hourly replay. The hourly test compares the set of announced post IDs against 13 expected cases in an [adapted data set](../test/fixtures/README.md). This catches regressions. Future announcements can use different wording.

The [delivery tests](../test/health-delivery.test.ts) inject storage and sender failures. The [clock tests](../test/time.test.ts) compare time conversions with the runtime's time-zone data, including weeks when the US and Europe change clocks on different dates.
