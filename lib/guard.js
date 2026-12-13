import { readFile } from "node:fs/promises";
import { join } from "node:path";
import v8 from "node:v8";

export const DEFAULT_GUARD_CONFIG = {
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

export function mergeGuardConfig(config = {}) {
  return {
    ...DEFAULT_GUARD_CONFIG,
    ...config,
    emergency: { ...DEFAULT_GUARD_CONFIG.emergency, ...(config.emergency ?? {}) }
  };
}

export function parseMemoryStat(text) {
  const value = { anonBytes: null, fileBytes: null };
  for (const line of String(text).split("\n")) {
    const [key, raw] = line.trim().split(/\s+/);
    if (key === "anon" && Number.isFinite(Number(raw))) value.anonBytes = Number(raw);
    if (key === "file" && Number.isFinite(Number(raw))) value.fileBytes = Number(raw);
  }
  return value;
}

export function parsePsi(text) {
  const value = { someAvg10: null, someAvg60: null, someAvg300: null };
  const match = /some\s+avg10=([0-9.]+)\s+avg60=([0-9.]+)\s+avg300=([0-9.]+)/.exec(String(text));
  if (match !== null) {
    value.someAvg10 = Number(match[1]);
    value.someAvg60 = Number(match[2]);
    value.someAvg300 = Number(match[3]);
  }
  return value;
}

export function parseSelfCgroup(text) {
  for (const line of String(text).split("\n")) {
    if (line.startsWith("0::")) {
      const path = line.slice(3).trim();
      return path === "" ? null : path;
    }
  }
  return null;
}

export async function collectHostStats({
  readText = (path) => readFile(path, "utf8"),
  heapSpaces = () => v8.getHeapSpaceStatistics(),
  memoryUsage = () => process.memoryUsage(),
  cgroupPath,
  cgroupRoot = "/sys/fs/cgroup",
  pressurePath = "/proc/pressure/memory",
  selfCgroupPath = "/proc/self/cgroup"
} = {}) {
  const errors = [];
  let cgroupAnonBytes = null;
  let psiSomeAvg10 = null;
  let oldSpaceBytes = null;
  let heapUsedBytes = 0;
  let rssBytes = null;

  let resolvedCgroup = cgroupPath;
  if (resolvedCgroup === undefined) {
    try {
      resolvedCgroup = parseSelfCgroup(await readText(selfCgroupPath));
    } catch (error) {
      errors.push(`self cgroup: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (resolvedCgroup === null || resolvedCgroup === undefined) {
    errors.push("cgroup path unavailable");
  } else {
    try {
      const stat = await readText(join(cgroupRoot, resolvedCgroup, "memory.stat"));
      cgroupAnonBytes = parseMemoryStat(stat).anonBytes;
    } catch (error) {
      errors.push(`memory.stat: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    psiSomeAvg10 = parsePsi(await readText(pressurePath)).someAvg10;
  } catch (error) {
    errors.push(`psi: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const spaces = heapSpaces();
    for (const space of spaces) {
      const name = space.space_name ?? space.name;
      const used = Number(space.space_used_size ?? space.used_size ?? 0);
      if (name === "old_space") oldSpaceBytes = used;
      heapUsedBytes += used;
    }
  } catch (error) {
    errors.push(`heap spaces: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    rssBytes = memoryUsage().rss;
  } catch (error) {
    errors.push(`memory usage: ${error instanceof Error ? error.message : String(error)}`);
  }

  return { oldSpaceBytes, heapUsedBytes, rssBytes, cgroupAnonBytes, psiSomeAvg10, errors };
}

export function evaluateSession({ session, host = {}, config = DEFAULT_GUARD_CONFIG }) {
  const events = Number(session?.events ?? 0);
  const turns = Number(session?.turns ?? 0);
  const canAct = session?.agentStatus !== "running";
  if (events >= config.rolloverAtEvents) {
    return { level: "rollover", canAct, reason: `events ${events} >= rolloverAtEvents ${config.rolloverAtEvents}` };
  }
  if (turns >= config.rolloverAtTurns) {
    return { level: "rollover", canAct, reason: `turns ${turns} >= rolloverAtTurns ${config.rolloverAtTurns}` };
  }
  if (events >= config.compactAtEvents) {
    const oldSpace = Number(host?.oldSpaceBytes ?? 0);
    if (oldSpace < config.compactHeapCeilingBytes) {
      return { level: "compact", canAct, reason: `events ${events} >= compactAtEvents ${config.compactAtEvents}` };
    }
    return { level: "warn", canAct, reason: `old_space ${oldSpace} >= compactHeapCeilingBytes ${config.compactHeapCeilingBytes}` };
  }
  if (events >= config.warnAtEvents) {
    return { level: "warn", canAct, reason: `events ${events} >= warnAtEvents ${config.warnAtEvents}` };
  }
  return { level: "ok", canAct, reason: "below thresholds" };
}

export function evaluateHost({ host = {}, config = DEFAULT_GUARD_CONFIG }) {
  const oldSpace = Number(host?.oldSpaceBytes ?? 0);
  const cgroup = Number(host?.cgroupAnonBytes ?? 0);
  if (oldSpace >= config.emergency.oldSpaceBytes || cgroup >= config.emergency.cgroupBytes) {
    return { level: "high", reason: "host pressure above guard threshold" };
  }
  return { level: "ok", reason: "below host thresholds" };
}

function safeArray(fn) {
  if (typeof fn !== "function") return [];
  try {
    const value = fn();
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

async function safeArrayAsync(fn) {
  if (typeof fn !== "function") return [];
  try {
    const value = await fn();
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export async function buildGuardState({ services = {}, config = DEFAULT_GUARD_CONFIG, collectHost = collectHostStats, now = Date.now } = {}) {
  const merged = mergeGuardConfig(config);
  let host;
  try {
    host = await collectHost();
  } catch (error) {
    host = { oldSpaceBytes: null, cgroupAnonBytes: null, psiSomeAvg10: null, rssBytes: null, errors: [String(error)] };
  }

  const available = typeof services.sessionServicesAvailable === "function"
    ? services.sessionServicesAvailable()
    : typeof services.listLiveSessions === "function" || typeof services.listStoredSessions === "function";
  const live = safeArray(services.listLiveSessions);
  const agents = safeArray(services.listAgents);
  const stored = await safeArrayAsync(services.listStoredSessions);
  const agentStatus = new Map();
  for (const agent of agents) {
    if (agent !== null && typeof agent === "object" && typeof agent.id === "string") agentStatus.set(agent.id, agent.status);
  }
  const storedById = new Map();
  for (const row of stored) {
    const id = row?.header?.id;
    if (typeof id === "string") storedById.set(id, row);
  }

  const rows = [];
  const liveIds = new Set();
  for (const session of live) {
    const id = session?.id;
    if (typeof id !== "string") continue;
    liveIds.add(id);
    const seq = Number.isFinite(Number(session.seq)) ? Number(session.seq) : 0;
    const storedRow = storedById.get(id);
    let sizeBytes = Number.isFinite(Number(storedRow?.sizeBytes)) ? Number(storedRow.sizeBytes) : 0;
    if (sizeBytes === 0 && typeof services.statSession === "function") {
      try {
        const stat = await services.statSession(id);
        if (Number.isFinite(Number(stat?.sizeBytes))) sizeBytes = Number(stat.sizeBytes);
      } catch {
        /* a stat failure leaves sizeBytes at 0 for this request */
      }
    }
    rows.push({
      id,
      cwd: session.cwd ?? storedRow?.header?.cwd,
      events: seq + 1,
      turns: null,
      sizeBytes,
      agentStatus: agentStatus.get(id) ?? session.agentStatus ?? "unknown",
      live: true
    });
  }
  for (const session of stored) {
    const id = session?.header?.id;
    if (typeof id !== "string" || liveIds.has(id)) continue;
    rows.push({
      id,
      cwd: session.header.cwd,
      events: null,
      turns: null,
      sizeBytes: Number.isFinite(Number(session.sizeBytes)) ? Number(session.sizeBytes) : 0,
      agentStatus: "unknown",
      live: false
    });
  }

  const hostLevel = evaluateHost({ host, config: merged });
  const sessions = rows.map((row) => {
    const result = evaluateSession({ session: { ...row, agentStatus: row.agentStatus }, host, config: merged });
    return { ...row, level: result.level, canAct: result.canAct, reason: result.reason };
  });

  return { available, host, hostLevel, sessions, sampledAt: now() };
}
