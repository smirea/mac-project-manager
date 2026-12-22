export type AutoStopIdle = "2h" | "12h" | "24h" | "3d" | "never";

export const AUTO_STOP_IDLE_OPTIONS: readonly AutoStopIdle[] = [
  "2h",
  "12h",
  "24h",
  "3d",
  "never",
] as const;

export const DEFAULT_AUTO_STOP_IDLE: AutoStopIdle = "2h";

export const AUTO_STOP_IDLE_MS: Record<AutoStopIdle, number | null> = {
  "2h": 2 * 60 * 60_000,
  "12h": 12 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
  "3d": 3 * 24 * 60 * 60_000,
  never: null,
};

export interface MachineConfig {
  name: string;
  domain?: string;
  tailscaleIp?: string;
  daemonPort: number;
}

export interface MpmConfig {
  machineName: string;
  baseDomain?: string;
  daemonPort: number;
  codeDirs: string[];
  machines: MachineConfig[];
  projectCommands: Record<string, string>;
  extraHosts?: Record<string, string>;
  autoStopIdle: AutoStopIdle;
}

export interface AliasEntry {
  name: string;
  port: number;
  projectName?: string;
  projectPath?: string;
}

export interface ListeningPort {
  port: number;
  pid: number;
  command: string;
  cwd?: string;
  aliases?: string[];
  url?: string;
}

export type ServerStatus = "running" | "stopped" | "starting" | "stopping" | "crashed";

export interface ServerTarget {
  id: string;
  name: string;
  path: string;
  branch?: string;
  isWorktree: boolean;
  running: boolean;
  managed: boolean;
  status: ServerStatus;
  pids: number[];
  ports: number[];
  configuredPort?: number;
  primaryPort?: number;
  aliases: string[];
  urls: string[];
  primaryUrl?: string;
  command?: string;
  canStart: boolean;
  startedAt?: string;
  exitCode?: number | null;
  hasLogs: boolean;
}

export interface ProjectState extends ServerTarget {
  worktrees: ServerTarget[];
}

export interface MachineInfo {
  name: string;
  hostname: string;
  domain?: string;
  tailscaleIp?: string;
  daemonPort: number;
  caddyRunning: boolean;
  caddyError?: string;
  uptimeSec: number;
  autoStopIdle: AutoStopIdle;
}

export interface MachineStateResponse {
  machine: MachineInfo;
  projects: ProjectState[];
  aliases: AliasEntry[];
  unattachedPorts: ListeningPort[];
  timestamp: string;
}

export interface LogLine {
  seq: number;
  timestamp: string;
  stream: "stdout" | "stderr" | "system";
  text: string;
}

export interface LogsResponse {
  path: string;
  managed: boolean;
  running: boolean;
  lines: LogLine[];
}

export interface MachineSnapshot {
  config: MachineConfig;
  isLocal: boolean;
  reachable: boolean;
  latencyMs?: number;
  error?: string;
  state?: MachineStateResponse;
}
