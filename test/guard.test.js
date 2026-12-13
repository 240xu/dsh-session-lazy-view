import test from "node:test";
import assert from "node:assert/strict";
import { buildGuardState, collectHostStats, parseMemoryStat, parsePsi, evaluateSession } from "../lib/guard.js";

const config = {
  warnAtEvents: 40000,
  compactAtEvents: 50000,
  compactHeapCeilingBytes: 2147483648,
  rolloverAtEvents: 60000,
  rolloverAtTurns: 250,
  emergency: {
    enabled: false,
    oldSpaceBytes: 2415919104,
    cgroupBytes: 3006477107
  }
};

const host = { oldSpaceBytes: 1000, cgroupAnonBytes: 1000, psiSomeAvg10: 0, rssBytes: 1, errors: [] };

function services(overrides = {}) {
  return {
    listLiveSessions: () => [{ id: "live", seq: 39999, cwd: "/w" }],
    listAgents: () => [{ id: "live", status: "idle" }],
    listStoredSessions: async () => [],
    statSession: async () => undefined,
    ...overrides
  };
}

test("parses cgroup anon and PSI", () => {
  assert.deepEqual(parseMemoryStat("anon 3145728000\nfile 123456\n"), { anonBytes: 3145728000, fileBytes: 123456 });
  assert.equal(parsePsi("some avg10=12.34 avg60=5.00 avg300=1.25 total=9\n").someAvg10, 12.34);
});

test("live session uses seq as events and reports warn", async () => {
  const state = await buildGuardState({ services: services(), config, collectHost: async () => host, now: () => 5000 });
  const row = state.sessions.find((s) => s.id === "live");
  assert.equal(state.available, true);
  assert.equal(row.events, 40000);
  assert.equal(row.live, true);
  assert.equal(row.level, "warn");
});

test("cold stored session appears with unknown events and known size", async () => {
  const state = await buildGuardState({
    services: services({
      listLiveSessions: () => [],
      listAgents: () => [],
      listStoredSessions: async () => [{ header: { id: "cold", cwd: "/w" }, sizeBytes: 137400976 }]
    }),
    config,
    collectHost: async () => host,
    now: () => 5000
  });
  const row = state.sessions.find((s) => s.id === "cold");
  assert.equal(row.events, null);
  assert.equal(row.live, false);
  assert.equal(row.sizeBytes, 137400976);
});

test("available is false when no dsh session services are mounted", async () => {
  const state = await buildGuardState({ services: {}, config, collectHost: async () => host, now: () => 5000 });
  assert.equal(state.available, false);
  assert.deepEqual(state.sessions, []);
});

test("rollover level wins over compact and running agent cannot act", () => {
  const value = evaluateSession({ session: { events: 63240, turns: 312, agentStatus: "running" }, host, config });
  assert.equal(value.level, "rollover");
  assert.equal(value.canAct, false);
});

test("reads Node's real heap space field names", async () => {
  const value = await collectHostStats({
    readText: async () => "anon 1\n",
    heapSpaces: () => [{ space_name: "old_space", space_used_size: 123 }, { space_name: "new_space", space_used_size: 7 }],
    memoryUsage: () => ({ rss: 456 }),
    cgroupPath: "/x",
    cgroupRoot: "/sys/fs/cgroup",
    pressurePath: "/proc/pressure/memory"
  }).then((v) => v);
  assert.equal(value.oldSpaceBytes, 123);
  assert.equal(value.heapUsedBytes, 130);
});

test("available flag follows mounted session services, not wrapper presence", async () => {
  const state = await buildGuardState({
    services: { listLiveSessions: () => [], sessionServicesAvailable: () => false },
    config,
    collectHost: async () => host,
    now: () => 5000
  });
  assert.equal(state.available, false);
});
