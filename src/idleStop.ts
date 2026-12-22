import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import type { ProjectState, ServerTarget } from "./types.ts";

export interface ManagedActivity {
  path: string;
  startedAtMs: number;
  lastOutputAtMs: number;
  hasSubscribers: boolean;
}

export interface IdleDecision {
  path: string;
  idleMs: number;
  lastActivityAtMs: number;
}

export function extractHostLabel(rawHost: string): string | undefined {
  const withoutPort = rawHost.trim().toLowerCase().replace(/:\d+$/, "");
  if (!withoutPort || /^\d+\.\d+\.\d+\.\d+$/.test(withoutPort) || withoutPort.startsWith("[")) {
    return undefined;
  }
  const dotIdx = withoutPort.indexOf(".");
  if (dotIdx <= 0) return undefined;
  const label = withoutPort.slice(0, dotIdx);
  if (!label || label === "_mpm") return undefined;
  return label;
}

export function parseCaddyAccessLogLines(text: string): Map<string, number> {
  const latestByLabel = new Map<string, number>();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as { ts?: unknown; request?: { host?: unknown } };
      if (typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) continue;
      if (typeof parsed.request?.host !== "string") continue;
      const label = extractHostLabel(parsed.request.host);
      if (!label) continue;
      const tsMs = Math.round(parsed.ts * 1000);
      const prev = latestByLabel.get(label) ?? 0;
      if (tsMs > prev) latestByLabel.set(label, tsMs);
    } catch {
      // Ignore partial or non-JSON lines
    }
  }
  return latestByLabel;
}

export class CaddyAccessLogTailer {
  private lastIno: number | undefined;
  private offset = 0;
  private remainder = "";
  private latestByLabel = new Map<string, number>();

  constructor(private readonly logPath: string) {}

  poll(): Map<string, number> {
    if (!existsSync(this.logPath)) return this.latestByLabel;
    let st;
    try {
      st = statSync(this.logPath);
    } catch {
      return this.latestByLabel;
    }

    if (this.lastIno !== st.ino || st.size < this.offset) {
      this.lastIno = st.ino;
      // On first read of a large pre-existing log, only scan the last 256 KiB.
      this.offset = Math.max(0, st.size - 256 * 1024);
      this.remainder = "";
    }

    const toRead = st.size - this.offset;
    if (toRead <= 0) return this.latestByLabel;

    let chunk = "";
    let fd: number | undefined;
    try {
      fd = openSync(this.logPath, "r");
      const buf = Buffer.allocUnsafe(toRead);
      const bytesRead = readSync(fd, buf, 0, toRead, this.offset);
      this.offset += bytesRead;
      chunk = buf.subarray(0, bytesRead).toString("utf8");
    } catch {
      return this.latestByLabel;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }

    const combined = this.remainder + chunk;
    const lastNewline = combined.lastIndexOf("\n");
    const complete = lastNewline >= 0 ? combined.slice(0, lastNewline + 1) : "";
    this.remainder = lastNewline >= 0 ? combined.slice(lastNewline + 1) : combined;

    if (complete) {
      const updates = parseCaddyAccessLogLines(complete);
      for (const [label, tsMs] of updates) {
        const prev = this.latestByLabel.get(label) ?? 0;
        if (tsMs > prev) this.latestByLabel.set(label, tsMs);
      }
    }

    return this.latestByLabel;
  }
}

function collectTargetsByPath(projects: ProjectState[]): Map<string, ServerTarget> {
  const byPath = new Map<string, ServerTarget>();
  for (const project of projects) {
    byPath.set(project.path, project);
    for (const wt of project.worktrees) {
      byPath.set(wt.path, wt);
    }
  }
  return byPath;
}

export function findIdleManagedPaths(options: {
  managed: ManagedActivity[];
  projects: ProjectState[];
  lastRequestByLabel: Map<string, number>;
  timeoutMs: number | null;
  nowMs: number;
}): IdleDecision[] {
  const { managed, projects, lastRequestByLabel, timeoutMs, nowMs } = options;
  if (timeoutMs === null || timeoutMs <= 0) return [];

  const targetsByPath = collectTargetsByPath(projects);
  const idle: IdleDecision[] = [];

  for (const entry of managed) {
    if (entry.hasSubscribers) continue;

    let lastActivityAtMs = Math.max(entry.startedAtMs, entry.lastOutputAtMs);
    const target = targetsByPath.get(entry.path);
    if (target) {
      const labels = new Set<string>();
      for (const alias of target.aliases) labels.add(alias.toLowerCase());
      for (const port of target.ports) labels.add(String(port));
      if (target.configuredPort !== undefined) labels.add(String(target.configuredPort));
      if (target.primaryPort !== undefined) labels.add(String(target.primaryPort));

      for (const label of labels) {
        const reqTs = lastRequestByLabel.get(label);
        if (reqTs && reqTs > lastActivityAtMs) {
          lastActivityAtMs = reqTs;
        }
      }
    }

    const idleMs = nowMs - lastActivityAtMs;
    if (idleMs >= timeoutMs) {
      idle.push({ path: entry.path, idleMs, lastActivityAtMs });
    }
  }

  return idle;
}
