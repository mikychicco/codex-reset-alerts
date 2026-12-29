import { describe, expect, it } from "vitest";
import type { Sender } from "../src/ntfy";
import { _resetIsolateMemory, runPoll } from "../src/poll";
import { freshState, loadState, STATE_KEY, type RadarState } from "../src/state";
import { crSnap, down, FakeKV, idAt, T } from "./helpers";

const start = T("2026-12-28T17:00:00Z");
const today = "2026-12-28";
const yesterday = "2026-12-27";

// One source recovers, the other reaches the warning threshold, and the heartbeat is due.
async function setup(writes = 0, resetCount = 0) {
  const kv = new FakeKV();
  const env = { RADAR_KV: kv as unknown as KVNamespace };
  const state = freshState(start);
  state.heartbeatDate = yesterday;
  state.health["codex-reset"] = { ...state.health["codex-reset"], streak: 12, warned: true };
  state.health.didreset.streak = 9;
  state.kv.writes = writes;
  await kv.put(STATE_KEY, JSON.stringify(state));
  const tweets = ["today", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
    .slice(0, resetCount)
    .map((day, i) => ({ id: idAt("2026-12-28T09:00:00Z", i), text: `Global reset ${day} at 10am PT` }));
  const saved = () => loadState(env.RADAR_KV, start);
  const poll = (minute: number, sender: Sender = async () => ({ ok: true, status: 200 })) => {
    _resetIsolateMemory();
    const now = new Date(start.getTime() + minute * 60_000);
    return runPoll({ env, now, sender, snapshots: [crSnap({ now, tweets }), down("didreset", now)] });
  };
  return { kv, saved, poll };
}

function expectReserved(s: RadarState) {
  expect(s.health["codex-reset"]).toMatchObject({ streak: 0, warned: false });
  expect(s.health.didreset).toMatchObject({ streak: 10, warned: true });
  expect(s.heartbeatDate).toBe(today);
}

describe("health alert delivery", () => {
  it("holds all three alerts during a KV outage and sends them once after it clears", async () => {
    const { kv, poll } = await setup();
    kv.failPuts = true;
    for (const minute of [0, 1]) {
      const r = await poll(minute);
      expect(r.pushes).toHaveLength(0);
      expect(r.wrote).toBe(false);
      expect(r.state.kv.writes).toBe(0);
      expect(r.state.heartbeatDate).toBe(yesterday);
      expect(r.state.health["codex-reset"].warned).toBe(true);
      expect(r.state.health.didreset.warned).toBe(false);
    }
    kv.failPuts = false;
    expect((await poll(2)).pushes).toHaveLength(3);
    expect((await poll(3)).pushes).toHaveLength(0);
  });

  it("reserves the whole batch before the first send and survives a lost final write", async () => {
    const { kv, saved, poll } = await setup();
    kv.failAfter = kv.puts + 1;
    const reservations: RadarState[] = [];
    const result = await poll(0, async () => {
      reservations.push(await saved());
      return { ok: true, status: 200 };
    });
    expect(result.pushes).toHaveLength(3);
    reservations.forEach(expectReserved);
    expectReserved(await saved());
    expect(result.state.kv.writes).toBe(1);
    expect((await poll(1)).pushes).toHaveLength(0);
  });

  it("retries failed deliveries without treating a recovered source as down", async () => {
    const { saved, poll } = await setup();
    const first = await poll(0, async () => ({ ok: false, status: 503 }));
    expect(first.pushes.filter((p) => !p.ok)).toHaveLength(3);
    const failed = await saved();
    expect(failed.health["codex-reset"]).toMatchObject({
      streak: 0,
      warned: true,
      lastOkAt: start.toISOString(),
    });
    expect(failed.health.didreset.warned).toBe(false);
    expect(failed.heartbeatDate).toBe(yesterday);
    expect(failed.log.map((e) => e.action)).toEqual(
      expect.arrayContaining(["recovered_push_failed", "warn_failed"]),
    );
    let recovery = "";
    const retry = await poll(1, async (msg) => {
      if (msg.title.includes("recovered")) recovery = msg.message;
      return { ok: true, status: 200 };
    });
    expect(retry.pushes.filter((p) => p.ok)).toHaveLength(3);
    expect(recovery).toContain("Back online");
    expect(recovery).not.toContain("0 failed polls");
    expect(recovery).not.toContain("both sources");
    const s = await saved();
    expect(s.health["codex-reset"]).toMatchObject({ streak: 0, warned: false });
    expect(s.health.didreset.warned).toBe(true);
    expect(s.heartbeatDate).toBe(today);
    expect(s.log.map((e) => e.action)).toEqual(expect.arrayContaining(["recovered", "warned", "sent"]));
    expect((await poll(2)).pushes).toHaveLength(0);
  });

  it("isolates a rejected delivery and retries just that alert", async () => {
    const { poll } = await setup();
    const first = await poll(0, async (msg) => {
      if (msg.title.includes("warning")) throw new Error("offline");
      return { ok: true, status: 200 };
    });
    expect(first.pushes.filter((p) => p.ok)).toHaveLength(2);
    expect((await poll(1)).pushes.map((p) => p.title)).toEqual(["Radar warning: didreset failing"]);
  });

  it("sends nothing at 995 writes and leaves every alert pending", async () => {
    const { kv, poll, saved } = await setup(995);
    const before = await saved();
    const count = kv.puts;
    expect((await poll(0)).pushes).toHaveLength(0);
    expect(kv.puts).toBe(count);
    expect(await saved()).toEqual(before);
    expect((await poll(15 * 60)).pushes).toHaveLength(3); // Next day, 09:00 Rome
    expect((await saved()).kv).toEqual({ day: "2026-12-29", writes: 2 });
  });

  it("reserves only the health notices that fit alongside resets on the final write", async () => {
    const { poll, saved } = await setup(994, 3);
    const r = await poll(0);
    expect(r.pushes.map((p) => p.priority)).toEqual([5, 3, 3, 2, 3]);
    const s = await saved();
    expect(s.kv.writes).toBe(995);
    expect(s.health["codex-reset"]).toMatchObject({ streak: 0, warned: false });
    expect(s.health.didreset.warned).toBe(true);
    expect(s.heartbeatDate).toBe(yesterday);
  });

  it("uses the last write for the five selected resets only, even when one fails", async () => {
    const { poll, saved } = await setup(994, 6);
    const r = await poll(0, async (m) => ({ ok: m.priority !== 5, status: m.priority === 5 ? 503 : 200 }));
    expect(r.decisions).toHaveLength(6);
    expect(r.pushes.map((p) => p.priority)).toEqual([5, 3, 3, 3, 3]);
    expect(r.pushes[0].ok).toBe(false);
    const s = await saved();
    expect(s.kv.writes).toBe(995);
    // No spare write for a rollback. A reservation is not proof of delivery.
    expect(Object.keys(s.records)).toEqual(r.decisions.slice(0, 5).map((d) => d.key));
    expect(s.health["codex-reset"]).toMatchObject({ streak: 0, warned: true });
    expect(s.health.didreset.warned).toBe(false);
    expect(s.heartbeatDate).toBe(yesterday);
    expect((await poll(1)).pushes).toHaveLength(0);
  });

  it("delivers health messages deferred by the five-push cap on the next poll", async () => {
    const { poll } = await setup(0, 5);
    expect((await poll(0)).pushes.map((p) => p.priority)).toEqual([5, 3, 3, 3, 3]);
    expect((await poll(1)).pushes.map((p) => p.priority).sort()).toEqual([1, 2, 3]);
    expect((await poll(2)).pushes).toHaveLength(0);
  });
});
