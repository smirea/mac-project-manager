import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { CADDY_ADMIN_PORT } from "./caddy.ts";
import { STANDARD_PATH } from "./config.ts";
import type {
  AliasEntry,
  ListeningPort,
  MpmConfig,
  ProjectState,
  ServerStatus,
  ServerTarget,
} from "./types.ts";

export interface ManagedProcessInfo {
  path: string;
  pid: number;
  status: ServerStatus;
  command: string;
  startedAt: string;
  exitCode: number | null;
  hasLogs: boolean;
}

export interface ParsedEnvPorts {
  primaryPort?: number;
  apiPort?: number;
  allPorts: number[];
  hostAlias?: string;
}

const PRIMARY_PORT_KEYS = ["WEB_PORT", "UI_PORT", "CLIENT_PORT", "APP_PORT", "PORT"] as const;
const HOST_KEYS = ["WEB_HOST", "UI_HOST", "CLIENT_HOST", "VITE_HOST"] as const;

export function parseEnvText(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIdx + 1).trim();
    // Strip trailing inline comments outside quotes (env-manager schema annotations `# {int}`).
    if (value.startsWith("'") || value.startsWith('"')) {
      const quote = value[0]!;
      const closeIdx = value.indexOf(quote, 1);
      value = closeIdx > 0 ? value.slice(1, closeIdx) : value.slice(1);
    } else {
      const hashIdx = value.indexOf("#");
      if (hashIdx >= 0) value = value.slice(0, hashIdx).trim();
    }
    if (value !== "") result[key] = value;
  }
  return result;
}

export function parseEnvPorts(dir: string): ParsedEnvPorts {
  const merged: Record<string, string> = {};
  for (const filename of [".env", ".env.local", ".env.override"]) {
    const filePath = path.join(dir, filename);
    if (!existsSync(filePath)) continue;
    try {
      Object.assign(merged, parseEnvText(readFileSync(filePath, "utf8")));
    } catch {
      // Ignore unreadable env files
    }
  }

  const allPortsSet = new Set<number>();
  for (const [key, val] of Object.entries(merged)) {
    if (key === "PORT" || key.endsWith("_PORT")) {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 1 && n <= 65_535) allPortsSet.add(n);
    }
  }

  let primaryPort: number | undefined;
  for (const key of PRIMARY_PORT_KEYS) {
    const n = Number(merged[key]);
    if (Number.isInteger(n) && n >= 1 && n <= 65_535) {
      primaryPort = n;
      break;
    }
  }

  const apiPortNum = Number(merged.API_PORT);
  const apiPort =
    Number.isInteger(apiPortNum) && apiPortNum >= 1 && apiPortNum <= 65_535
      ? apiPortNum
      : undefined;

  let hostAlias: string | undefined;
  for (const key of HOST_KEYS) {
    const raw = merged[key];
    if (!raw) continue;
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\.localhost$/, "");
    if (/^[a-z0-9][a-z0-9-]*$/.test(cleaned)) {
      hostAlias = cleaned;
      break;
    }
  }

  return {
    primaryPort,
    apiPort,
    allPorts: [...allPortsSet].sort((a, b) => a - b),
    hostAlias,
  };
}

export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function detectStartCommand(dir: string, projectName: string, config: MpmConfig): string | undefined {
  if (config.projectCommands[projectName]) return config.projectCommands[projectName];
  if (config.projectCommands[dir]) return config.projectCommands[dir];

  const pkg = readJsonSafe(path.join(dir, "package.json")) as { scripts?: Record<string, string> } | undefined;
  if (pkg?.scripts?.dev) return "bun run dev";
  if (pkg?.scripts?.["dev:web"]) return "bun run dev:web";
  if (pkg?.scripts?.start) return "bun run start";
  return undefined;
}

const HTTP_CLIENT_DEPS = [
  "vite",
  "next",
  "nuxt",
  "@sveltejs/kit",
  "react-scripts",
  "astro",
  "@remix-run/dev",
  "webpack-dev-server",
  "@tanstack/start",
] as const;

const HTTP_CLIENT_SUBDIRS = [
  "apps/web",
  "apps/ui",
  "apps/client",
  "app-web",
  "client",
  "web",
  "ui",
  "frontend",
] as const;

const WEB_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mjs",
  "next.config.ts",
  "next.config.js",
  "next.config.mjs",
  "svelte.config.js",
  "svelte.config.ts",
  "astro.config.mjs",
  "astro.config.ts",
  "nuxt.config.ts",
] as const;

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function packageHasHttpClient(pkg: Record<string, unknown>): boolean {
  const deps = (pkg.dependencies ?? {}) as Record<string, unknown>;
  const devDeps = (pkg.devDependencies ?? {}) as Record<string, unknown>;
  // Chrome extensions built with WXT aren't browser HTTP apps.
  if ("wxt" in deps || "wxt" in devDeps) return false;
  for (const dep of HTTP_CLIENT_DEPS) {
    if (dep in deps || dep in devDeps) return true;
  }
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  for (const key of ["dev", "dev:web", "start"]) {
    const val = scripts[key];
    if (
      typeof val === "string" &&
      /\b(vite|next\s+dev|react-scripts\s+start|astro\s+dev|nuxt\s+dev)\b|\.html\b/.test(val)
    ) {
      return true;
    }
  }
  return false;
}

export function hasHttpClientProject(dir: string, envPorts: ParsedEnvPorts): boolean {
  if (envPorts.hostAlias || envPorts.primaryPort !== undefined) return true;

  const rootPkg = readJsonSafe(path.join(dir, "package.json"));
  if (rootPkg) {
    const rootDeps = {
      ...((rootPkg.dependencies ?? {}) as Record<string, unknown>),
      ...((rootPkg.devDependencies ?? {}) as Record<string, unknown>),
    };
    if ("wxt" in rootDeps) return false;
    if (packageHasHttpClient(rootPkg)) return true;
  }

  for (const cfgFile of WEB_CONFIG_FILES) {
    if (existsSync(path.join(dir, cfgFile))) return true;
  }

  for (const sub of HTTP_CLIENT_SUBDIRS) {
    const subDir = path.join(dir, sub);
    if (!existsSync(subDir)) continue;
    const subPkg = readJsonSafe(path.join(subDir, "package.json"));
    if (subPkg && packageHasHttpClient(subPkg)) return true;
    for (const cfgFile of WEB_CONFIG_FILES) {
      if (existsSync(path.join(subDir, cfgFile))) return true;
    }
  }

  return false;
}

export interface DiscoveredWorktree {
  path: string;
  name: string;
  branch?: string;
}

export function discoverWorktrees(repoPath: string): DiscoveredWorktree[] {
  const worktreesDir = path.join(repoPath, ".git", "worktrees");
  if (!existsSync(worktreesDir)) return [];

  const found: DiscoveredWorktree[] = [];
  let entries: string[];
  try {
    entries = readdirSync(worktreesDir);
  } catch {
    return [];
  }

  for (const entry of entries) {
    const metaDir = path.join(worktreesDir, entry);
    const gitdirFile = path.join(metaDir, "gitdir");
    if (!existsSync(gitdirFile)) continue;
    try {
      const gitdirTarget = readFileSync(gitdirFile, "utf8").trim();
      const wtPath = safeRealpath(path.dirname(gitdirTarget));
      if (!existsSync(wtPath)) continue;

      let branch: string | undefined;
      const headFile = path.join(metaDir, "HEAD");
      if (existsSync(headFile)) {
        const head = readFileSync(headFile, "utf8").trim();
        if (head.startsWith("ref: refs/heads/")) {
          branch = head.slice("ref: refs/heads/".length);
        } else if (head.length >= 7) {
          branch = head.slice(0, 7);
        }
      }

      found.push({
        path: wtPath,
        name: branch || path.basename(wtPath),
        branch,
      });
    } catch {
      // Skip malformed worktree metadata
    }
  }

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export interface ProcessSnapshot {
  pid: number;
  ppid: number;
  command: string;
  cwd?: string;
}

export function parseLsofListenOutput(output: string): { pid: number; command: string; port: number }[] {
  const results: { pid: number; command: string; port: number }[] = [];
  const seen = new Set<string>();
  let pid = 0;
  let command = "";

  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      command = "";
    } else if (line.startsWith("c")) {
      command = line.slice(1);
    } else if (line.startsWith("n") && pid > 0) {
      const colonIdx = line.lastIndexOf(":");
      if (colonIdx < 0) continue;
      const port = Number(line.slice(colonIdx + 1));
      if (!Number.isInteger(port) || port < 1 || port > 65_535) continue;
      const key = `${pid}:${port}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ pid, command, port });
      }
    }
  }
  return results;
}

/** The working directory of each of these processes. */
export function readCwds(pids: number[], env?: Record<string, string | undefined>): Map<number, string> {
  if (pids.length === 0) return new Map();
  const lsof = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")], {
    stdout: "pipe",
    stderr: "ignore",
    env,
  });
  return parseLsofCwdOutput(lsof.stdout.toString("utf8"));
}

export function parseLsofCwdOutput(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
    } else if (line.startsWith("n") && pid > 0) {
      cwds.set(pid, safeRealpath(line.slice(1)));
    }
  }
  return cwds;
}

export function parsePsOutput(output: string): Map<number, { ppid: number; command: string }> {
  const map = new Map<number, { ppid: number; command: string }>();
  for (const line of output.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    map.set(Number(match[1]), { ppid: Number(match[2]), command: match[3]! });
  }
  return map;
}

const IGNORED_COMMANDS = new Set([
  "caddy",
  "mDNSResponder",
  "rapportd",
  "ControlCenter",
  "AirPlayXPCHelper",
  "sharingd",
  "identityservicesd",
  "Tailscale",
  "tailscaled",
  "IPNExtension",
]);

export function scanListeningPorts(daemonPort: number): {
  listeners: ListeningPort[];
  processes: Map<number, ProcessSnapshot>;
} {
  const env = { ...process.env, PATH: STANDARD_PATH };
  const lsofListen = Bun.spawnSync(
    ["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"],
    { stdout: "pipe", stderr: "ignore", env },
  );

  const rawListeners = parseLsofListenOutput(lsofListen.stdout.toString("utf8")).filter((item) => {
    if (item.pid === process.pid) return false;
    // Skip macOS ephemeral ports (>=49152) and privileged/internal proxy ports.
    if (
      item.port < 1024 ||
      item.port >= 49_152 ||
      item.port === CADDY_ADMIN_PORT ||
      item.port === daemonPort
    ) {
      return false;
    }
    if (IGNORED_COMMANDS.has(item.command)) return false;
    return true;
  });

  if (rawListeners.length === 0) {
    return { listeners: [], processes: new Map() };
  }

  const pids = [...new Set(rawListeners.map((r) => r.pid))];
  const ps = Bun.spawnSync(["/bin/ps", "-axo", "pid=,ppid=,command="], {
    stdout: "pipe",
    stderr: "ignore",
    env,
  });

  const cwds = readCwds(pids, env);
  const psMap = parsePsOutput(ps.stdout.toString("utf8"));

  const processes = new Map<number, ProcessSnapshot>();
  for (const [pid, info] of psMap) {
    processes.set(pid, {
      pid,
      ppid: info.ppid,
      command: info.command,
      cwd: cwds.get(pid),
    });
  }

  const listeners: ListeningPort[] = rawListeners
    .map((item) => {
      const fullCmd = psMap.get(item.pid)?.command ?? item.command;
      return {
        port: item.port,
        pid: item.pid,
        command: fullCmd,
        cwd: cwds.get(item.pid),
      };
    })
    .filter(
      (item) =>
        !/^\/(System|usr\/libexec|usr\/sbin|Applications)\//.test(item.command) &&
        !/\.app\/Contents\//.test(item.command),
    );

  return { listeners, processes };
}

export function buildUrls(options: {
  aliases: string[];
  primaryPort?: number;
  domain?: string;
}): { urls: string[]; primaryUrl?: string } {
  const { aliases, primaryPort, domain } = options;
  const urls: string[] = [];

  if (aliases.length > 0) {
    for (const alias of aliases) {
      if (domain) urls.push(`https://${alias}.${domain}`);
      urls.push(`https://${alias}.localhost`);
    }
  } else if (primaryPort) {
    if (domain) urls.push(`https://${primaryPort}.${domain}`);
    urls.push(`https://${primaryPort}.localhost`);
  }

  return { urls, primaryUrl: urls[0] };
}

export function pickPrimaryPort(options: {
  listeningPorts: number[];
  configuredPort?: number;
  aliasPorts: number[];
  knownPorts?: number[];
}): number | undefined {
  const { listeningPorts, configuredPort, aliasPorts, knownPorts = [] } = options;
  if (configuredPort && listeningPorts.includes(configuredPort)) return configuredPort;
  for (const aliasPort of aliasPorts) {
    if (listeningPorts.includes(aliasPort)) return aliasPort;
  }
  for (const knownPort of knownPorts) {
    if (listeningPorts.includes(knownPort)) return knownPort;
  }
  if (listeningPorts.length > 0) return Math.min(...listeningPorts);
  if (configuredPort) return configuredPort;
  return aliasPorts[0];
}

export function resolveTargetUrls(options: {
  listeningPorts: number[];
  configuredPort?: number;
  knownPorts?: number[];
  explicitAliases: Pick<AliasEntry, "name" | "port">[];
  domain?: string;
}): {
  primaryPort?: number;
  aliases: string[];
  urls: string[];
  primaryUrl?: string;
} {
  const { listeningPorts, configuredPort, knownPorts, explicitAliases, domain } = options;
  const primaryPort = pickPrimaryPort({
    listeningPorts,
    configuredPort,
    aliasPorts: explicitAliases.map((a) => a.port),
    knownPorts,
  });

  const primaryAliases = explicitAliases
    .filter((a) => !primaryPort || a.port === primaryPort)
    .map((a) => a.name);
  const aliases = [
    ...new Set([
      ...primaryAliases,
      ...explicitAliases.map((a) => a.name),
    ]),
  ];

  // When actively listening, only use aliases routing to the live port so we never advertise a 502 URL.
  const urlAliases = listeningPorts.length > 0 || primaryAliases.length > 0 ? primaryAliases : aliases;

  const { urls, primaryUrl } = buildUrls({
    aliases: urlAliases,
    primaryPort,
    domain,
  });

  return { primaryPort, aliases, urls, primaryUrl };
}

export function isPathInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

function isLikelyExternalDevServer(listener: ListeningPort): boolean {
  if (listener.port < 1024 || listener.port > 49_151) return false;
  if (listener.command.startsWith('/Applications/')) return false;
  if (/\.(app)\/Contents\//.test(listener.command)) return false;
  return /\b(bun|node|vite|next|wrangler|workerd|python|uvicorn|gunicorn|ruby|rails|cargo|deno|go|php|java|convex)\b/i.test(
    listener.command,
  );
}

export function discoverMachineProjects(options: {
  config: MpmConfig;
  aliases: AliasEntry[];
  managed: Map<string, ManagedProcessInfo>;
  domain?: string;
}): { projects: ProjectState[]; unattachedPorts: ListeningPort[] } {
  const { config, aliases, managed, domain } = options;
  const { listeners } = scanListeningPorts(config.daemonPort);

  const aliasesByPort = new Map<number, AliasEntry[]>();
  const aliasesByPath = new Map<string, AliasEntry[]>();
  const aliasesByProjectName = new Map<string, AliasEntry[]>();
  for (const alias of aliases) {
    const portList = aliasesByPort.get(alias.port) ?? [];
    portList.push(alias);
    aliasesByPort.set(alias.port, portList);
    if (alias.projectName) {
      const key = alias.projectName.toLowerCase();
      const nameList = aliasesByProjectName.get(key) ?? [];
      nameList.push(alias);
      aliasesByProjectName.set(key, nameList);
    }
    if (alias.projectPath) {
      const normalized = safeRealpath(alias.projectPath);
      const pathList = aliasesByPath.get(normalized) ?? [];
      pathList.push(alias);
      aliasesByPath.set(normalized, pathList);
    }
  }

  interface RawRepo {
    name: string;
    path: string;
    envPorts: ParsedEnvPorts;
    command?: string;
    worktrees: DiscoveredWorktree[];
  }

  const repoByPath = new Map<string, RawRepo>();

  for (const codeDir of config.codeDirs) {
    if (!existsSync(codeDir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(codeDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(".") || entry === "node_modules" || entry === "mac-project-manager") {
        continue;
      }
      const fullPath = safeRealpath(path.join(codeDir, entry));
      try {
        if (!statSync(fullPath).isDirectory()) continue;
      } catch {
        continue;
      }
      if (repoByPath.has(fullPath)) continue;

      const envPorts = parseEnvPorts(fullPath);
      const command = detectStartCommand(fullPath, entry, config);
      const worktrees = discoverWorktrees(fullPath);
      const hasAlias =
        aliasesByProjectName.has(entry.toLowerCase()) ||
        aliasesByPath.has(fullPath) ||
        (envPorts.primaryPort !== undefined && aliasesByPort.has(envPorts.primaryPort)) ||
        aliases.some((a) => a.name === entry.toLowerCase());
      const hasRunningListener =
        managed.has(fullPath) ||
        worktrees.some((wt) => managed.has(wt.path)) ||
        listeners.some(
          (l) =>
            l.cwd !== undefined &&
            (isPathInside(l.cwd, fullPath) || worktrees.some((wt) => isPathInside(l.cwd!, wt.path))),
        );

      if (!hasRunningListener && !hasAlias && !hasHttpClientProject(fullPath, envPorts)) {
        continue;
      }

      repoByPath.set(fullPath, {
        name: entry,
        path: fullPath,
        envPorts,
        command,
        worktrees,
      });
    }
  }

  // Also include any managed path outside codeDirs.
  for (const [managedPath] of managed) {
    const insideKnown = [...repoByPath.values()].some(
      (repo) =>
        repo.path === managedPath || repo.worktrees.some((wt) => wt.path === managedPath),
    );
    if (!insideKnown && existsSync(managedPath)) {
      const name = path.basename(managedPath);
      repoByPath.set(managedPath, {
        name,
        path: managedPath,
        envPorts: parseEnvPorts(managedPath),
        command: detectStartCommand(managedPath, name, config),
        worktrees: [],
      });
    }
  }

  // Match every listening port to the most specific path (worktree before main repo).
  const targetPaths: { path: string; isWorktree: boolean }[] = [];
  for (const repo of repoByPath.values()) {
    targetPaths.push({ path: repo.path, isWorktree: false });
    for (const wt of repo.worktrees) {
      targetPaths.push({ path: wt.path, isWorktree: true });
    }
  }
  targetPaths.sort((a, b) => b.path.length - a.path.length);

  const listenersByTarget = new Map<string, ListeningPort[]>();
  const matchedListenerKeys = new Set<string>();

  for (const listener of listeners) {
    const key = `${listener.pid}:${listener.port}`;
    if (listener.cwd) {
      const matched = targetPaths.find((target) => isPathInside(listener.cwd!, target.path));
      if (matched) {
        const list = listenersByTarget.get(matched.path) ?? [];
        list.push(listener);
        listenersByTarget.set(matched.path, list);
        matchedListenerKeys.add(key);
        continue;
      }
    }
  }

  // Fallback match by configured port when cwd wasn't inside the repo directory.
  for (const listener of listeners) {
    const key = `${listener.pid}:${listener.port}`;
    if (matchedListenerKeys.has(key)) continue;
    for (const repo of repoByPath.values()) {
      if (repo.envPorts.allPorts.includes(listener.port)) {
        const list = listenersByTarget.get(repo.path) ?? [];
        list.push(listener);
        listenersByTarget.set(repo.path, list);
        matchedListenerKeys.add(key);
        break;
      }
    }
  }

  const buildTarget = (args: {
    name: string;
    targetPath: string;
    isWorktree: boolean;
    branch?: string;
    envPorts: ParsedEnvPorts;
    command?: string;
    explicitAliases: AliasEntry[];
  }): ServerTarget => {
    const targetListeners = listenersByTarget.get(args.targetPath) ?? [];
    const managedInfo = managed.get(args.targetPath);

    const listeningPorts = [...new Set(targetListeners.map((l) => l.port))].sort((a, b) => a - b);
    const pids = [...new Set(targetListeners.map((l) => l.pid))];
    if (managedInfo && (managedInfo.status === "running" || managedInfo.status === "starting")) {
      if (!pids.includes(managedInfo.pid)) pids.unshift(managedInfo.pid);
    }

    const running =
      listeningPorts.length > 0 ||
      managedInfo?.status === "running" ||
      managedInfo?.status === "starting";

    const status: ServerStatus = managedInfo
      ? managedInfo.status === "stopped" && listeningPorts.length > 0
        ? "running"
        : managedInfo.status
      : running
        ? "running"
        : "stopped";

    const aliasPorts = args.explicitAliases.map((a) => a.port);
    const {
      primaryPort,
      aliases: allAliasNames,
      urls,
      primaryUrl,
    } = resolveTargetUrls({
      listeningPorts,
      configuredPort: args.envPorts.primaryPort,
      knownPorts: args.envPorts.allPorts,
      explicitAliases: args.explicitAliases,
      domain,
    });

    return {
      id: args.targetPath,
      name: args.name,
      path: args.targetPath,
      branch: args.branch,
      isWorktree: args.isWorktree,
      running,
      managed: Boolean(managedInfo),
      status,
      pids,
      ports: listeningPorts,
      configuredPort: args.envPorts.primaryPort ?? aliasPorts[0],
      primaryPort,
      aliases: allAliasNames,
      urls,
      primaryUrl,
      command: managedInfo?.command ?? args.command,
      canStart: Boolean(managedInfo?.command ?? args.command),
      startedAt: managedInfo?.startedAt,
      exitCode: managedInfo?.exitCode,
      hasLogs: Boolean(managedInfo?.hasLogs),
    };
  };

  const projects: ProjectState[] = [];

  const repoNamesLower = new Set([...repoByPath.values()].map((r) => r.name.toLowerCase()));
  const hostAliasesLower = new Set(
    [...repoByPath.values()].flatMap((r) => (r.envPorts.hostAlias ? [r.envPorts.hostAlias] : [])),
  );

  for (const repo of repoByPath.values()) {
    const repoAliases = new Map<string, AliasEntry>();
    for (const a of aliasesByProjectName.get(repo.name.toLowerCase()) ?? []) repoAliases.set(a.name, a);
    for (const a of aliasesByPath.get(repo.path) ?? []) repoAliases.set(a.name, a);
    for (const a of aliases) {
      if (a.projectName && a.projectName.toLowerCase() !== repo.name.toLowerCase()) continue;
      if (a.projectPath && safeRealpath(a.projectPath) !== repo.path) continue;
      if (a.name === repo.name.toLowerCase()) repoAliases.set(a.name, a);
      if (repo.envPorts.hostAlias && a.name === repo.envPorts.hostAlias) repoAliases.set(a.name, a);
      if (repo.envPorts.primaryPort && a.port === repo.envPorts.primaryPort) {
        const isGenericShortAlias =
          !repoNamesLower.has(a.name) && !hostAliasesLower.has(a.name);
        if (
          isGenericShortAlias ||
          a.name.startsWith(repo.name.toLowerCase()) ||
          (repo.envPorts.hostAlias && a.name.startsWith(repo.envPorts.hostAlias))
        ) {
          repoAliases.set(a.name, a);
        }
      }
    }

    const worktreeStates = repo.worktrees
      .map((wt) => {
        const wtEnv = parseEnvPorts(wt.path);
        const wtCmd = detectStartCommand(wt.path, repo.name, config);
        const wtListeners = listenersByTarget.get(wt.path) ?? [];
        const wtPorts = new Set<number>([
          ...wtListeners.map((l) => l.port),
          ...(wtEnv.primaryPort ? [wtEnv.primaryPort] : []),
        ]);
        const wtAliases = new Map<string, AliasEntry>();
        for (const a of aliasesByPath.get(wt.path) ?? []) wtAliases.set(a.name, a);
        for (const port of wtPorts) {
          for (const a of aliasesByPort.get(port) ?? []) {
            if (a.projectName) continue;
            if (!a.projectPath || safeRealpath(a.projectPath) === wt.path) {
              wtAliases.set(a.name, a);
            }
          }
        }
        return buildTarget({
          name: wt.name,
          targetPath: wt.path,
          isWorktree: true,
          branch: wt.branch,
          envPorts: wtEnv,
          command: wtCmd,
          explicitAliases: [...wtAliases.values()],
        });
      })
      .sort((a, b) => Number(b.running) - Number(a.running) || a.name.localeCompare(b.name));

    const mainTarget = buildTarget({
      name: repo.name,
      targetPath: repo.path,
      isWorktree: false,
      envPorts: repo.envPorts,
      command: repo.command,
      explicitAliases: [...repoAliases.values()],
    });

    projects.push({
      ...mainTarget,
      worktrees: worktreeStates,
    });
  }

  projects.sort((a, b) => {
    const aActive = a.running || a.worktrees.some((w) => w.running);
    const bActive = b.running || b.worktrees.some((w) => w.running);
    if (aActive !== bActive) return Number(bActive) - Number(aActive);
    const aHasRoute = a.aliases.length > 0 || a.configuredPort !== undefined;
    const bHasRoute = b.aliases.length > 0 || b.configuredPort !== undefined;
    if (aHasRoute !== bHasRoute) return Number(bHasRoute) - Number(aHasRoute);
    return a.name.localeCompare(b.name);
  });

  const unattachedPorts = listeners
    .filter((l) => !matchedListenerKeys.has(`${l.pid}:${l.port}`) && isLikelyExternalDevServer(l))
    .map((l) => {
      const portAliases = (aliasesByPort.get(l.port) ?? []).map((a) => a.name);
      const { primaryUrl } = buildUrls({ aliases: portAliases, primaryPort: l.port, domain });
      return {
        ...l,
        aliases: portAliases,
        url: primaryUrl,
      };
    })
    .sort((a, b) => a.port - b.port);

  return { projects, unattachedPorts };
}
