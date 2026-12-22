import type { Subprocess } from "bun";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { allowedViteHosts, PROJECT_LOGS_DIR, STANDARD_PATH } from "./config.ts";
import {
  detectStartCommand,
  isPathInside,
  parseLsofCwdOutput,
  safeRealpath,
  scanListeningPorts,
  type ManagedProcessInfo,
} from "./discovery.ts";
import type { ManagedActivity } from "./idleStop.ts";
import type { LogLine, MpmConfig, ServerStatus } from "./types.ts";

const MAX_BUFFER_LINES = 2_000;
const STOP_TIMEOUT_MS = 4_000;

interface ManagedEntry {
  path: string;
  command: string;
  proc?: Subprocess<"ignore", "pipe", "pipe">;
  pid: number;
  status: ServerStatus;
  startedAt: string;
  startedAtMs: number;
  lastOutputAtMs: number;
  exitCode: number | null;
  seq: number;
  lines: LogLine[];
  logFile: string;
  subscribers: Set<(line: LogLine) => void>;
}

const DEV_RUNNER_PATTERN =
  /\b(concurrently|bun|node|npm|pnpm|yarn|vite|next|wrangler|workerd|turbo|tsx|uvicorn|gunicorn|python|rails|ruby|cargo|deno|convex)\b/i;

function logFileForPath(targetPath: string): string {
  mkdirSync(PROJECT_LOGS_DIR, { recursive: true });
  const base = path.basename(targetPath).replace(/[^a-zA-Z0-9._-]+/g, "_");
  const hash = createHash("sha1").update(targetPath).digest("hex").slice(0, 8);
  return path.join(PROJECT_LOGS_DIR, `${base}-${hash}.log`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already dead
    }
  }
}

export class ProcessManager {
  private entries = new Map<string, ManagedEntry>();

  getManagedMap(): Map<string, ManagedProcessInfo> {
    const map = new Map<string, ManagedProcessInfo>();
    for (const [key, entry] of this.entries) {
      map.set(key, {
        path: entry.path,
        pid: entry.pid,
        status: entry.status,
        command: entry.command,
        startedAt: entry.startedAt,
        exitCode: entry.exitCode,
        hasLogs: entry.lines.length > 0 || existsSync(entry.logFile),
      });
    }
    return map;
  }

  getRunningActivity(): ManagedActivity[] {
    const running: ManagedActivity[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.proc || (entry.status !== "running" && entry.status !== "starting")) continue;
      running.push({
        path: entry.path,
        startedAtMs: entry.startedAtMs,
        lastOutputAtMs: entry.lastOutputAtMs,
        hasSubscribers: entry.subscribers.size > 0,
      });
    }
    return running;
  }

  getLogs(targetPath: string, limit = 200): {
    managed: boolean;
    running: boolean;
    lines: LogLine[];
  } {
    const normalized = safeRealpath(targetPath);
    const entry = this.entries.get(normalized);
    if (entry) {
      return {
        managed: true,
        running: entry.status === "running" || entry.status === "starting",
        lines: entry.lines.slice(-Math.max(1, limit)),
      };
    }

    const logFile = logFileForPath(normalized);
    if (existsSync(logFile)) {
      const rawLines = readFileSync(logFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(-Math.max(1, limit));
      const lines: LogLine[] = rawLines.map((raw, idx) => {
        try {
          return JSON.parse(raw) as LogLine;
        } catch {
          return {
            seq: idx + 1,
            timestamp: new Date().toISOString(),
            stream: "stdout",
            text: raw,
          };
        }
      });
      return { managed: false, running: false, lines };
    }

    return { managed: false, running: false, lines: [] };
  }

  subscribeLogs(targetPath: string, onLine: (line: LogLine) => void): () => void {
    const normalized = safeRealpath(targetPath);
    let entry = this.entries.get(normalized);
    if (!entry) {
      entry = {
        path: normalized,
        command: "",
        pid: 0,
        status: "stopped",
        startedAt: "",
        startedAtMs: 0,
        lastOutputAtMs: 0,
        exitCode: null,
        seq: 0,
        lines: [],
        logFile: logFileForPath(normalized),
        subscribers: new Set(),
      };
      this.entries.set(normalized, entry);
    }
    entry.subscribers.add(onLine);
    return () => {
      entry.subscribers.delete(onLine);
      if (entry.subscribers.size === 0 && !entry.proc && entry.lines.length === 0) {
        this.entries.delete(normalized);
      }
    };
  }

  async start(
    targetPath: string,
    config: MpmConfig,
    explicitCommand?: string,
  ): Promise<{ pid: number; command: string }> {
    const normalized = safeRealpath(targetPath);
    if (!existsSync(normalized)) {
      throw new Error(`Project directory does not exist: ${normalized}`);
    }

    const existing = this.entries.get(normalized);
    if (existing?.proc && (existing.status === "running" || existing.status === "starting")) {
      return { pid: existing.pid, command: existing.command };
    }

    const command =
      explicitCommand?.trim() ||
      detectStartCommand(normalized, path.basename(normalized), config);
    if (!command) {
      throw new Error(
        `No start command found for ${normalized} (no "dev" or "start" script in package.json and no configured command).`,
      );
    }

    const logFile = logFileForPath(normalized);
    writeFileSync(logFile, "", "utf8");

    const viteHosts = allowedViteHosts(config);
    const existingViteHosts = process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
    const mergedViteHosts = [...new Set([...existingViteHosts, ...viteHosts])].join(",");

    const spawnEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PATH: STANDARD_PATH,
    };
    if (mergedViteHosts) {
      spawnEnv.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = mergedViteHosts;
    }

    // POSIX::setsid puts the child in its own process group (PGID == PID) so stop kills the whole tree.
    const proc = Bun.spawn(
      ["/usr/bin/perl", "-MPOSIX", "-e", "POSIX::setsid(); exec @ARGV", "--", "/bin/sh", "-c", command],
      {
        cwd: normalized,
        env: spawnEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const subscribers = existing?.subscribers ?? new Set<(line: LogLine) => void>();
    const nowMs = Date.now();
    const entry: ManagedEntry = {
      path: normalized,
      command,
      proc,
      pid: proc.pid,
      status: "running",
      startedAt: new Date(nowMs).toISOString(),
      startedAtMs: nowMs,
      lastOutputAtMs: nowMs,
      exitCode: null,
      seq: existing?.seq ?? 0,
      lines: [],
      logFile,
      subscribers,
    };
    this.entries.set(normalized, entry);

    this.pushLine(entry, "system", `Started \`${command}\` (pid ${proc.pid})`);
    void this.pipeStream(entry, proc.stdout, "stdout");
    void this.pipeStream(entry, proc.stderr, "stderr");

    void proc.exited.then((code) => {
      if (this.entries.get(normalized)?.proc !== proc) return;
      entry.proc = undefined;
      entry.exitCode = code;
      if (entry.status !== "stopping") {
        entry.status = code === 0 ? "stopped" : "crashed";
      } else {
        entry.status = "stopped";
      }
      this.pushLine(entry, "system", `Process exited with code ${code}`);
    });

    return { pid: proc.pid, command };
  }

  async stop(
    targetPath: string,
    daemonPort: number,
    reason?: string,
  ): Promise<{ stoppedPids: number[] }> {
    const normalized = safeRealpath(targetPath);
    const stoppedPids: number[] = [];

    const entry = this.entries.get(normalized);
    if (entry?.proc) {
      const proc = entry.proc;
      const pid = entry.pid;
      entry.status = "stopping";
      this.pushLine(
        entry,
        "system",
        reason ? `${reason}; stopping process group ${pid}...` : `Stopping process group ${pid}...`,
      );
      killGroup(pid, "SIGTERM");
      stoppedPids.push(pid);

      const exited = await Promise.race([
        proc.exited.then(() => true),
        Bun.sleep(STOP_TIMEOUT_MS).then(() => false),
      ]);
      if (!exited) {
        this.pushLine(entry, "system", `Force-killing process group ${pid}`);
        killGroup(pid, "SIGKILL");
        await Promise.race([proc.exited, Bun.sleep(1_000)]);
      }
      entry.proc = undefined;
      entry.status = "stopped";
    }

    // Also stop any externally-started dev servers listening from inside this directory.
    const { listeners, processes } = scanListeningPorts(daemonPort);
    const matchingListeners = listeners.filter(
      (listener) => listener.cwd && isPathInside(listener.cwd, normalized),
    );

    const ancestorCandidates = new Set<number>();
    for (const listener of matchingListeners) {
      let cursor = processes.get(listener.pid)?.ppid;
      for (let depth = 0; depth < 6 && cursor && cursor > 1; depth++) {
        const parent = processes.get(cursor);
        if (!parent || !DEV_RUNNER_PATTERN.test(parent.command)) break;
        ancestorCandidates.add(parent.pid);
        cursor = parent.ppid;
      }
    }
    const ancestorCwds =
      ancestorCandidates.size > 0
        ? parseLsofCwdOutput(
            Bun.spawnSync(
              ["/usr/sbin/lsof", "-a", "-d", "cwd", "-Fpn", "-p", [...ancestorCandidates].join(",")],
              { stdout: "pipe", stderr: "ignore" },
            ).stdout.toString("utf8"),
          )
        : new Map<number, string>();

    const externalPids = new Set<number>();
    for (const listener of matchingListeners) {
      externalPids.add(listener.pid);
      let cursor = processes.get(listener.pid)?.ppid;
      for (let depth = 0; depth < 6 && cursor && cursor > 1; depth++) {
        const parent = processes.get(cursor);
        if (!parent) break;
        const parentCwd = parent.cwd ?? ancestorCwds.get(parent.pid);
        if (parentCwd && isPathInside(parentCwd, normalized) && DEV_RUNNER_PATTERN.test(parent.command)) {
          externalPids.add(parent.pid);
          cursor = parent.ppid;
        } else {
          break;
        }
      }
    }

    if (externalPids.size > 0) {
      for (const pid of externalPids) {
        try {
          process.kill(pid, "SIGTERM");
          stoppedPids.push(pid);
        } catch {
          // Ignore already exited
        }
      }
      const deadline = Date.now() + STOP_TIMEOUT_MS;
      while (Date.now() < deadline && [...externalPids].some(pidAlive)) {
        await Bun.sleep(100);
      }
      for (const pid of externalPids) {
        if (pidAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Ignore
          }
        }
      }
    }

    return { stoppedPids: [...new Set(stoppedPids)] };
  }

  async restart(
    targetPath: string,
    config: MpmConfig,
    explicitCommand?: string,
  ): Promise<{ pid: number; command: string }> {
    await this.stop(targetPath, config.daemonPort);
    return this.start(targetPath, config, explicitCommand);
  }

  async stopAll(daemonPort: number): Promise<void> {
    const runningPaths = [...this.entries.values()]
      .filter((entry) => entry.proc)
      .map((entry) => entry.path);
    await Promise.all(runningPaths.map((p) => this.stop(p, daemonPort)));
  }

  private async pipeStream(
    entry: ManagedEntry,
    stream: ReadableStream<Uint8Array>,
    kind: "stdout" | "stderr",
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let remainder = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        remainder += decoder.decode(value, { stream: true });
        const parts = remainder.split(/\r?\n/);
        remainder = parts.pop() ?? "";
        for (const text of parts) {
          this.pushLine(entry, kind, text);
        }
      }
      if (remainder.length > 0) {
        this.pushLine(entry, kind, remainder);
      }
    } catch {
      // Stream closed on process exit
    } finally {
      reader.releaseLock();
    }
  }

  private pushLine(entry: ManagedEntry, stream: LogLine["stream"], text: string): void {
    const nowMs = Date.now();
    if (stream === "stdout" || stream === "stderr") {
      entry.lastOutputAtMs = nowMs;
    }
    const line: LogLine = {
      seq: ++entry.seq,
      timestamp: new Date(nowMs).toISOString(),
      stream,
      text,
    };
    entry.lines.push(line);
    if (entry.lines.length > MAX_BUFFER_LINES) {
      entry.lines.splice(0, entry.lines.length - MAX_BUFFER_LINES);
    }
    try {
      appendFileSync(entry.logFile, `${JSON.stringify(line)}\n`, "utf8");
    } catch {
      // Ignore disk write failure
    }
    for (const subscriber of entry.subscribers) {
      try {
        subscriber(line);
      } catch {
        // Ignore broken subscriber
      }
    }
  }
}
