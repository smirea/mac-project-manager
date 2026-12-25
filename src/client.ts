import { machineBaseUrl, requireApiToken } from "./config.ts";
import type {
  AliasEntry,
  AutoStopIdle,
  LogLine,
  LogsResponse,
  MachineConfig,
  MachineSnapshot,
  MachineStateResponse,
  MpmConfig,
} from "./types.ts";

const LOCAL_TIMEOUT_MS = 2_000;
const REMOTE_TIMEOUT_MS = 4_000;

type CaddyReload = { reloaded: boolean; error?: string };

/** The configured machines a `--machine` value selects, which is none for a name that is not configured. */
export function matchMachines(config: MpmConfig, selector?: string): MachineConfig[] {
  if (!selector || selector === "all") return config.machines;
  const name = selector === "local" ? config.machineName : selector;
  return config.machines.filter((m) => m.name === name);
}

export class MpmClient {
  private token: string;

  constructor(private config: MpmConfig, token?: string) {
    this.token = token ?? requireApiToken();
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
    };
  }

  private timeoutFor(machine: MachineConfig): number {
    return machine.name === this.config.machineName ? LOCAL_TIMEOUT_MS : REMOTE_TIMEOUT_MS;
  }

  resolveMachines(selector?: string): MachineConfig[] {
    const machines = matchMachines(this.config, selector);
    if (machines.length > 0 || !selector || selector === "all") return machines;
    if (selector === "local") throw new Error(`Local machine "${this.config.machineName}" not found in config.`);
    const names = this.config.machines.map((m) => m.name).join(", ");
    throw new Error(`Unknown machine "${selector}". Configured machines: ${names}`);
  }

  async fetchState(machine: MachineConfig): Promise<MachineSnapshot> {
    const isLocal = machine.name === this.config.machineName;
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const started = performance.now();
    try {
      const res = await fetch(`${baseUrl}/api/state`, {
        headers: this.headers(),
        signal: AbortSignal.timeout(this.timeoutFor(machine)),
      });
      const latencyMs = Math.round(performance.now() - started);
      if (!res.ok) {
        const text = await res.text();
        return { config: machine, isLocal, reachable: false, latencyMs, error: `HTTP ${res.status}: ${text}` };
      }
      const state = (await res.json()) as MachineStateResponse;
      return { config: machine, isLocal, reachable: true, latencyMs, state };
    } catch (error) {
      return {
        config: machine,
        isLocal,
        reachable: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async fetchAllStates(selector?: string): Promise<MachineSnapshot[]> {
    const machines = this.resolveMachines(selector);
    return Promise.all(machines.map((m) => this.fetchState(m)));
  }

  private async request<T>(
    machine: MachineConfig,
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: object,
    timeoutMs = 10_000,
  ): Promise<T> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: this.headers(),
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = (await res.json()) as T & { error?: unknown };
    if (!res.ok) throw new Error(String(data.error ?? `HTTP ${res.status}`));
    return data;
  }

  postAction(
    machine: MachineConfig,
    endpoint: "/api/projects/start" | "/api/projects/stop" | "/api/projects/restart",
    body: { path: string; command?: string },
  ): Promise<Record<string, unknown>> {
    return this.request(machine, "POST", endpoint, body, 15_000);
  }

  async fetchLogs(machine: MachineConfig, targetPath: string, lines = 200): Promise<LogsResponse> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const url = `${baseUrl}/api/logs?path=${encodeURIComponent(targetPath)}&lines=${lines}&follow=0`;
    const res = await fetch(url, {
      headers: this.headers(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch logs (${res.status}): ${await res.text()}`);
    }
    return (await res.json()) as LogsResponse;
  }

  async streamLogs(
    machine: MachineConfig,
    targetPath: string,
    lines: number,
    onLine: (line: LogLine) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const url = `${baseUrl}/api/logs?path=${encodeURIComponent(targetPath)}&lines=${lines}&follow=1`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "text/event-stream",
      },
      signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to stream logs (${res.status}): ${await res.text()}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const rawEvent of events) {
          for (const line of rawEvent.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              onLine(JSON.parse(line.slice(6)) as LogLine);
            } catch {
              // Ignore malformed event
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  setAlias(
    machine: MachineConfig,
    name: string,
    port: number,
    projectPath?: string,
  ): Promise<{ ok: boolean; alias: AliasEntry; caddy?: CaddyReload }> {
    const body = { port, ...(projectPath ? { projectPath } : {}) };
    return this.request(machine, "PUT", `/api/aliases/${encodeURIComponent(name)}`, body);
  }

  renameAlias(
    machine: MachineConfig,
    options: { oldName?: string; newName: string; port?: number; projectName?: string; projectPath?: string },
  ): Promise<{ ok: boolean; alias: AliasEntry; caddy?: CaddyReload }> {
    return this.request(machine, "POST", "/api/aliases/rename", options);
  }

  removeAlias(machine: MachineConfig, name: string): Promise<{ ok: boolean; removed: boolean; caddy?: CaddyReload }> {
    return this.request(machine, "DELETE", `/api/aliases/${encodeURIComponent(name)}`);
  }

  setAutoStopIdle(machine: MachineConfig, autoStopIdle: AutoStopIdle): Promise<{ ok: boolean; autoStopIdle: AutoStopIdle }> {
    return this.request(machine, "PUT", "/api/settings", { autoStopIdle });
  }
}
