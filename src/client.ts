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
    if (!selector || selector === "all") return this.config.machines;
    if (selector === "local") {
      const local = this.config.machines.find((m) => m.name === this.config.machineName);
      if (!local) throw new Error(`Local machine "${this.config.machineName}" not found in config.`);
      return [local];
    }
    const found = this.config.machines.find((m) => m.name === selector);
    if (!found) {
      const names = this.config.machines.map((m) => m.name).join(", ");
      throw new Error(`Unknown machine "${selector}". Configured machines: ${names}`);
    }
    return [found];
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

  async postAction(
    machine: MachineConfig,
    endpoint: "/api/projects/start" | "/api/projects/stop" | "/api/projects/restart",
    body: { path: string; command?: string },
  ): Promise<Record<string, unknown>> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(String(data.error ?? `HTTP ${res.status}`));
    }
    return data;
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

  async setAlias(
    machine: MachineConfig,
    name: string,
    port: number,
    projectPath?: string,
  ): Promise<{ ok: boolean; alias: AliasEntry; caddy?: { reloaded: boolean; error?: string } }> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const res = await fetch(`${baseUrl}/api/aliases/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify({ port, ...(projectPath ? { projectPath } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as {
      ok: boolean;
      alias: AliasEntry;
      caddy?: { reloaded: boolean; error?: string };
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }

  async renameAlias(
    machine: MachineConfig,
    options: { oldName?: string; newName: string; port?: number; projectName?: string; projectPath?: string },
  ): Promise<{ ok: boolean; alias: AliasEntry; caddy?: { reloaded: boolean; error?: string } }> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const res = await fetch(`${baseUrl}/api/aliases/rename`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(options),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as {
      ok: boolean;
      alias: AliasEntry;
      caddy?: { reloaded: boolean; error?: string };
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }

  async removeAlias(
    machine: MachineConfig,
    name: string,
  ): Promise<{ ok: boolean; removed: boolean; caddy?: { reloaded: boolean; error?: string } }> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const res = await fetch(`${baseUrl}/api/aliases/${encodeURIComponent(name)}`, {
      method: "DELETE",
      headers: this.headers(),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as {
      ok: boolean;
      removed: boolean;
      caddy?: { reloaded: boolean; error?: string };
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }

  async setAutoStopIdle(
    machine: MachineConfig,
    autoStopIdle: AutoStopIdle,
  ): Promise<{ ok: boolean; autoStopIdle: AutoStopIdle }> {
    const baseUrl = machineBaseUrl(machine, this.config.machineName);
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify({ autoStopIdle }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as {
      ok: boolean;
      autoStopIdle: AutoStopIdle;
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }
}
