// Replay one announcement through the production decision and formatting code.
// Fixed clock, local data, no network or delivery credentials.
import { classify } from "../src/classify";
import { decide, type AlertRecord } from "../src/decide";
import { formatAlert } from "../src/format";
import { localHHMM, ROME } from "../src/time";
import { replayAt } from "../test/helpers";

let records: Record<string, AlertRecord> = {};

console.log("\n19 December 2026  /  Europe/Rome  /  offline replay");
console.log("Announcement: a global reset by 4 pm Pacific.\n");
for (const clock of ["06:30", "07:00", "15:00", "16:05", "22:00"]) {
  const now = new Date(`2026-12-19T${clock}:00Z`);
  const { cr, dr } = replayAt(now);
  const event = classify([cr, dr], now).find((v) => v.key === "burn:2026-12-19");
  if (!event) throw new Error(`Missing replay event at ${clock} UTC`);
  const step = decide([event], records, now);
  records = step.records;
  const [decision] = step.decisions;
  const when = localHHMM(now, ROME);
  if (!decision.send) {
    const reason = decision.action === "deferred_quiet_hours" ? "Quiet hours" : "Already notified";
    console.log(`${when}   HOLD   ${reason}`);
    continue;
  }
  const alert = formatAlert(event, now, { updated: decision.updated, timeZone: ROME });
  console.log(`${when}   SEND   ${alert.title}`);
  console.log(`               ${alert.message.split("\n")[0]}`);
}
console.log("\nSimulated only. Adapted data from https://codex-reset.com/ and https://didreset.com/codex.\n");
