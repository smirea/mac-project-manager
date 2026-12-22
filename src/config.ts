import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import {
  AUTO_STOP_IDLE_OPTIONS,
  DEFAULT_AUTO_STOP_IDLE,
  type AliasEntry,
  type AutoStopIdle,
  type MachineConfig,
  type MpmConfig,
} from "./types.ts";

export const DEFAULT_DAEMON_PORT = 42_990;
export const REPO_ROOT = path.resolve(import.meta.dir, "..");
export const CONFIG_DIR = path.join(homedir(), ".config", "mac-project-manager");
export const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
export const ALIASES_PATH = path.join(CONFIG_DIR, "aliases.json");
export const CADDYFILE_PATH = path.join(CONFIG_DIR, "Caddyfile");
export const DATA_DIR = path.join(homedir(), ".local", "share", "mac-project-manager");
export const CADDY_BIN_PATH = path.join(DATA_DIR, "bin", "caddy");
export const LOGS_DIR = path.join(homedir(), "Library", "Logs", "mac-project-manager");
export const ACCESS_LOG_PATH = path.join(LOGS_DIR, "access.log");
export const PROJECT_LOGS_DIR = path.join(LOGS_DIR, "projects");

export const DAEMON_LAUNCHD_LABEL = "dev.stefan.mac-project-manager.daemon";
export const CADDY_LAUNCHD_LABEL = "dev.stefan.mac-project-manager.caddy";

export const STANDARD_PATH = [
  path.join(homedir(), ".bun", "bin"),
  path.join(homedir(), ".local", "share", "vite-plus", "bin"),
  path.join(homedir(), "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
].join(":");

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/")) return path.join(homedir(), inputPath.slice(2));
  return inputPath;
}

export function sanitizeMachineName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function validateAutoStopIdle(raw: string): AutoStopIdle {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (normalized === "3days" || normalized === "3day") return "3d";
  if ((AUTO_STOP_IDLE_OPTIONS as readonly string[]).includes(normalized)) {
    return normalized as AutoStopIdle;
  }
  throw new Error(
    `Invalid autoStopIdle "${raw}". Expected one of: ${AUTO_STOP_IDLE_OPTIONS.join(", ")}.`,
  );
}

export function defaultConfig(): MpmConfig {
  const name = sanitizeMachineName(hostname()) || "mac";
  return {
    machineName: name,
    daemonPort: DEFAULT_DAEMON_PORT,
    codeDirs: [path.join(homedir(), "code")],
    machines: [{ name, daemonPort: DEFAULT_DAEMON_PORT }],
    projectCommands: {},
    autoStopIdle: DEFAULT_AUTO_STOP_IDLE,
  };
}

export function loadConfig(): MpmConfig {
  if (!existsSync(CONFIG_PATH)) return defaultConfig();
  const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Partial<MpmConfig>;
  const fallback = defaultConfig();
  const machineName = parsed.machineName || fallback.machineName;
  const daemonPort = parsed.daemonPort ?? DEFAULT_DAEMON_PORT;
  const machines =
    parsed.machines && parsed.machines.length > 0
      ? parsed.machines.map((m) => ({
          ...m,
          daemonPort: m.daemonPort ?? DEFAULT_DAEMON_PORT,
        }))
      : [{ name: machineName, domain: parsed.baseDomain ? `${machineName}.${parsed.baseDomain}` : undefined, daemonPort }];
  let autoStopIdle: AutoStopIdle = DEFAULT_AUTO_STOP_IDLE;
  if (typeof parsed.autoStopIdle === "string") {
    try {
      autoStopIdle = validateAutoStopIdle(parsed.autoStopIdle);
    } catch {
      autoStopIdle = DEFAULT_AUTO_STOP_IDLE;
    }
  }
  return {
    machineName,
    baseDomain: parsed.baseDomain,
    daemonPort,
    codeDirs: (parsed.codeDirs && parsed.codeDirs.length > 0 ? parsed.codeDirs : fallback.codeDirs).map(expandHome),
    machines,
    projectCommands: parsed.projectCommands ?? {},
    ...(parsed.extraHosts ? { extraHosts: parsed.extraHosts } : {}),
    autoStopIdle,
  };
}

export function saveConfig(config: MpmConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

export function loadAliases(): AliasEntry[] {
  if (!existsSync(ALIASES_PATH)) return [];
  const raw = JSON.parse(readFileSync(ALIASES_PATH, "utf8")) as AliasEntry[];
  return raw
    .filter((entry) => entry && typeof entry.name === "string" && Number.isInteger(entry.port))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function saveAliases(aliases: AliasEntry[]): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const sorted = [...aliases].sort((a, b) => a.name.localeCompare(b.name));
  writeFileSync(ALIASES_PATH, `${JSON.stringify(sorted, null, 2)}\n`, "utf8");
}

export function validateAliasName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\.localhost$/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(cleaned)) {
    throw new Error(
      `Invalid alias "${raw}". Use a single DNS label (lowercase letters, digits, hyphens, max 63 chars).`,
    );
  }
  if (cleaned === "_mpm" || /^\d+$/.test(cleaned)) {
    throw new Error(`Alias "${cleaned}" is reserved (numeric labels route directly to ports).`);
  }
  return cleaned;
}

export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid port "${port}". Must be an integer between 1 and 65535.`);
  }
  return port;
}

export interface AliasRenameInput {
  oldName?: string;
  newName: string;
  port?: number;
  projectName?: string;
  projectPath?: string;
}

export function applyAliasRename(
  existing: AliasEntry[],
  input: AliasRenameInput,
): { aliases: AliasEntry[]; entry: AliasEntry; removed: string | null } {
  const newName = validateAliasName(input.newName);
  const oldName = input.oldName ? validateAliasName(input.oldName) : undefined;
  const requestedProjectName = input.projectName?.trim() || undefined;
  const requestedProjectKey = requestedProjectName?.toLowerCase();

  const prevEntry =
    (oldName ? existing.find((a) => a.name === oldName) : undefined) ??
    (requestedProjectKey
      ? existing.find((a) => a.projectName?.toLowerCase() === requestedProjectKey) ??
        existing.find(
          (a) =>
            a.name === requestedProjectKey ||
            (a.projectPath !== undefined &&
              path.basename(a.projectPath).toLowerCase() === requestedProjectKey),
        )
      : undefined);

  const port = validatePort(
    input.port !== undefined ? Number(input.port) : (prevEntry?.port ?? Number.NaN),
  );
  const projectName = requestedProjectName ?? prevEntry?.projectName;
  const projectKey = projectName?.toLowerCase();
  const projectPath = input.projectPath ?? prevEntry?.projectPath;

  const aliases = existing.filter((a) => {
    if (a.name === newName || a.name === oldName) return false;
    if (projectKey) {
      if (a.projectName?.toLowerCase() === projectKey) return false;
      if (a.port === port && !a.projectName) {
        if (a.name === projectKey) return false;
        if (a.projectPath && path.basename(a.projectPath).toLowerCase() === projectKey) {
          return false;
        }
      }
    }
    return true;
  });

  const entry: AliasEntry = {
    name: newName,
    port,
    ...(projectName ? { projectName } : {}),
    ...(projectPath ? { projectPath } : {}),
  };
  aliases.push(entry);

  return {
    aliases,
    entry,
    removed: oldName && oldName !== newName ? oldName : null,
  };
}

export function machineBaseUrl(machine: MachineConfig, localMachineName: string): string {
  if (machine.name === localMachineName) {
    return `http://127.0.0.1:${machine.daemonPort}`;
  }
  if (machine.domain) {
    return `https://_mpm.${machine.domain}`;
  }
  if (machine.tailscaleIp) {
    return `http://${machine.tailscaleIp}:${machine.daemonPort}`;
  }
  throw new Error(`Machine "${machine.name}" has neither domain nor tailscaleIp configured.`);
}

export function allowedViteHosts(config: MpmConfig): string[] {
  const domains = new Set<string>();
  for (const machine of config.machines) {
    if (machine.domain) domains.add(`.${machine.domain}`);
  }
  const localMachine = config.machines.find((m) => m.name === config.machineName);
  if (!localMachine?.domain && config.baseDomain) {
    domains.add(`.${config.machineName}.${config.baseDomain}`);
  }
  return [...domains].sort();
}

let cachedEnvValues: Record<string, string> | undefined;

function findEnvManagerBin(): string {
  const candidates = [
    Bun.which("env-manager"),
    path.join(homedir(), ".bun", "bin", "env-manager"),
    "/opt/homebrew/bin/env-manager",
    "/usr/local/bin/env-manager",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("`env-manager` was not found on PATH.");
}

export function loadRepoSecrets(): Record<string, string> {
  if (cachedEnvValues) return cachedEnvValues;
  const fromEnv: Record<string, string> = {};
  if (process.env.MPM_API_TOKEN) fromEnv.MPM_API_TOKEN = process.env.MPM_API_TOKEN;
  if (process.env.CLOUDFLARE_API_TOKEN) {
    fromEnv.CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
  }
  if (fromEnv.MPM_API_TOKEN && fromEnv.CLOUDFLARE_API_TOKEN) {
    cachedEnvValues = fromEnv;
    return cachedEnvValues;
  }

  try {
    const bin = findEnvManagerBin();
    const result = Bun.spawnSync([bin, "values"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, PATH: STANDARD_PATH },
    });
    if (result.exitCode === 0) {
      const parsed = JSON.parse(result.stdout.toString("utf8")) as Record<string, string>;
      cachedEnvValues = { ...parsed, ...fromEnv };
      return cachedEnvValues;
    }
  } catch {
    // Fall through to whatever is already in process.env
  }
  cachedEnvValues = fromEnv;
  return cachedEnvValues;
}

export function requireApiToken(): string {
  const token = process.env.MPM_API_TOKEN || loadRepoSecrets().MPM_API_TOKEN;
  if (!token) {
    throw new Error(
      "MPM_API_TOKEN is not set. Run `env-manager down` in ~/code/mac-project-manager or set MPM_API_TOKEN via env-manager.",
    );
  }
  return token;
}

export function requireCloudflareToken(): string {
  const token = process.env.CLOUDFLARE_API_TOKEN || loadRepoSecrets().CLOUDFLARE_API_TOKEN;
  if (!token) {
    throw new Error(
      "CLOUDFLARE_API_TOKEN is not set. Run `env-manager down` in ~/code/mac-project-manager.",
    );
  }
  return token;
}
