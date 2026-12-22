import { describe, expect, test } from "bun:test";
import { validateAutoStopIdle } from "./config.ts";
import { extractHostLabel, findIdleManagedPaths, parseCaddyAccessLogLines } from "./idleStop.ts";
import type { ProjectState } from "./types.ts";

function makeProject(overrides: Partial<ProjectState>): ProjectState {
  return {
    id: "/code/app",
    name: "app",
    path: "/code/app",
    isWorktree: false,
    running: true,
    managed: true,
    status: "running",
    pids: [1234],
    ports: [6220],
    configuredPort: 6220,
    primaryPort: 6220,
    aliases: ["app"],
    urls: ["https://app.localhost"],
    canStart: true,
    hasLogs: true,
    worktrees: [],
    ...overrides,
  };
}

describe("idle auto-stop rules", () => {
  test("validateAutoStopIdle accepts the five presets and rejects unknown durations", () => {
    expect(validateAutoStopIdle("2h")).toBe("2h");
    expect(validateAutoStopIdle("12h")).toBe("12h");
    expect(validateAutoStopIdle("24h")).toBe("24h");
    expect(validateAutoStopIdle("3d")).toBe("3d");
    expect(validateAutoStopIdle("3 days")).toBe("3d");
    expect(validateAutoStopIdle("3days")).toBe("3d");
    expect(validateAutoStopIdle("never")).toBe("never");
    expect(() => validateAutoStopIdle("5m")).toThrow();
  });

  test("extractHostLabel and parseCaddyAccessLogLines keep the latest timestamp per project label and ignore _mpm", () => {
    expect(extractHostLabel("whimsical.devbox.stf.lol:443")).toBe("whimsical");
    expect(extractHostLabel("6220.localhost")).toBe("6220");
    expect(extractHostLabel("_mpm.devbox.stf.lol")).toBeUndefined();
    expect(extractHostLabel("127.0.0.1:42990")).toBeUndefined();

    const log = [
      JSON.stringify({ ts: 1000.2, request: { host: "whimsical.devbox.stf.lol" } }),
      JSON.stringify({ ts: 1500.5, request: { host: "whimsical.localhost" } }),
      JSON.stringify({ ts: 1200.0, request: { host: "whimsical.devbox.stf.lol" } }),
      JSON.stringify({ ts: 1600.0, request: { host: "_mpm.devbox.stf.lol" } }),
      JSON.stringify({ ts: 1700.0, request: { host: "6220.localhost" } }),
      "not json",
    ].join("\n");

    const parsed = parseCaddyAccessLogLines(log);
    expect(parsed.get("whimsical")).toBe(1_500_500);
    expect(parsed.get("6220")).toBe(1_700_000);
    expect(parsed.has("_mpm")).toBe(false);
  });

  test("findIdleManagedPaths stops servers idle past the threshold while keeping active or observed servers running", () => {
    const hour = 60 * 60_000;
    const now = 10 * hour;

    const projects = [
      makeProject({ path: "/code/idle-app", name: "idle-app", aliases: ["idle"], ports: [6000] }),
      makeProject({ path: "/code/proxy-active", name: "proxy-active", aliases: ["proxied"], ports: [6010] }),
      makeProject({ path: "/code/output-active", name: "output-active", aliases: ["noisy"], ports: [6020] }),
      makeProject({ path: "/code/watched-logs", name: "watched-logs", aliases: ["watched"], ports: [6030] }),
    ];

    const managed = [
      { path: "/code/idle-app", startedAtMs: 0, lastOutputAtMs: 7 * hour, hasSubscribers: false },
      { path: "/code/proxy-active", startedAtMs: 0, lastOutputAtMs: 1 * hour, hasSubscribers: false },
      { path: "/code/output-active", startedAtMs: 0, lastOutputAtMs: 9 * hour, hasSubscribers: false },
      { path: "/code/watched-logs", startedAtMs: 0, lastOutputAtMs: 1 * hour, hasSubscribers: true },
    ];

    const lastRequestByLabel = new Map<string, number>([
      ["idle", 7 * hour],
      ["proxied", 9.5 * hour],
    ]);

    const result = findIdleManagedPaths({
      managed,
      projects,
      lastRequestByLabel,
      timeoutMs: 2 * hour,
      nowMs: now,
    });

    expect(result.map((r) => r.path)).toEqual(["/code/idle-app"]);

    const disabled = findIdleManagedPaths({
      managed,
      projects,
      lastRequestByLabel,
      timeoutMs: null,
      nowMs: now,
    });
    expect(disabled).toEqual([]);
  });
});
