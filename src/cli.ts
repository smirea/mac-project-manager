#!/usr/bin/env bun
import { existsSync } from "node:fs";
import path from "node:path";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { nextAvailablePort, reloadCaddy } from "./caddy.ts";
import { MpmClient } from "./client.ts";
import {
  applyAliasRename,
  DEFAULT_DAEMON_PORT,
  loadAliases,
  loadConfig,
  loadRepoSecrets,
  REPO_ROOT,
  sanitizeMachineName,
  saveAliases,
  saveConfig,
  validateAliasName,
  validateAutoStopIdle,
  validatePort,
} from "./config.ts";
import { runDaemon } from "./daemon.ts";
import { runSetup, uninstallLaunchAgents } from "./setup.ts";
import {
  AUTO_STOP_IDLE_OPTIONS,
  type MachineConfig,
  type MachineSnapshot,
  type ProjectState,
  type ServerTarget,
} from "./types.ts";

interface ResolvedTarget {
  machine: MachineConfig;
  project: ProjectState;
  target: ServerTarget;
}

function matchTargetInSnapshots(
  snapshots: MachineSnapshot[],
  query: string,
  options: { worktree?: string; preferRunning?: boolean; localMachineName: string },
): ResolvedTarget {
  const q = query.trim().toLowerCase();
  const qPort = /^\d+$/.test(q) ? Number(q) : undefined;
  const matches: ResolvedTarget[] = [];

  for (const snap of snapshots) {
    if (!snap.reachable || !snap.state) continue;
    for (const project of snap.state.projects) {
      const projectMatches =
        project.name.toLowerCase() === q ||
        project.path.toLowerCase() === q ||
        project.aliases.some((a) => a.toLowerCase() === q) ||
        (qPort !== undefined && (project.ports.includes(qPort) || project.primaryPort === qPort));

      if (options.worktree) {
        if (!projectMatches) continue;
        const wtQuery = options.worktree.trim().toLowerCase();
        const wtPort = /^\d+$/.test(wtQuery) ? Number(wtQuery) : undefined;
        for (const wt of project.worktrees) {
          if (
            wt.name.toLowerCase() === wtQuery ||
            wt.branch?.toLowerCase() === wtQuery ||
            path.basename(wt.path).toLowerCase() === wtQuery ||
            wt.path.toLowerCase() === wtQuery ||
            (wtPort !== undefined && (wt.ports.includes(wtPort) || wt.primaryPort === wtPort))
          ) {
            matches.push({ machine: snap.config, project, target: wt });
          }
        }
      } else {
        if (projectMatches) {
          matches.push({ machine: snap.config, project, target: project });
        }
        // Allow direct port/branch lookup for worktrees too when query matches a worktree directly.
        if (qPort !== undefined) {
          for (const wt of project.worktrees) {
            if (wt.ports.includes(qPort) || wt.primaryPort === qPort) {
              matches.push({ machine: snap.config, project, target: wt });
            }
          }
        }
      }
    }
  }

  if (matches.length === 0) {
    const suffix = options.worktree ? ` (worktree "${options.worktree}")` : "";
    throw new Error(`No project found matching "${query}"${suffix}.`);
  }

  if (matches.length === 1) return matches[0]!;

  if (options.preferRunning) {
    const running = matches.filter((m) => m.target.running);
    if (running.length === 1) return running[0]!;
  }

  const localOnly = matches.filter((m) => m.machine.name === options.localMachineName);
  if (localOnly.length === 1 && !options.preferRunning) return localOnly[0]!;

  const choices = matches
    .map((m) => `${m.target.name}@${m.machine.name} (${m.target.running ? "running" : "stopped"})`)
    .join(", ");
  throw new Error(
    `Multiple targets match "${query}": ${choices}. Pass --machine <name> to disambiguate.`,
  );
}

function formatStatus(snapshots: MachineSnapshot[], runningOnly: boolean): string {
  const lines: string[] = [];

  for (const snap of snapshots) {
    const label = snap.isLocal ? `${snap.config.name} (local)` : snap.config.name;
    const domain = snap.config.domain ? ` · *.${snap.config.domain}` : "";
    if (!snap.reachable || !snap.state) {
      lines.push(`\n● ${label}${domain}  [OFFLINE: ${snap.error ?? "unreachable"}]`);
      continue;
    }

    const caddyTag = snap.state.machine.caddyRunning ? "caddy ok" : "caddy DOWN";
    const latency = snap.latencyMs !== undefined ? `${snap.latencyMs}ms` : "";
    const autoStop = snap.state.machine.autoStopIdle
      ? `idle-stop ${snap.state.machine.autoStopIdle}`
      : "";
    const meta = [caddyTag, autoStop, latency].filter(Boolean).join(", ");
    lines.push(`\n● ${label}${domain}  [${meta}]`);

    const projects = runningOnly
      ? snap.state.projects.filter((p) => p.running || p.worktrees.some((w) => w.running))
      : snap.state.projects;

    if (projects.length === 0) {
      lines.push(runningOnly ? "  (no running projects)" : "  (no projects found)");
      continue;
    }

    for (const project of projects) {
      const dot = project.running ? "●" : "○";
      const portText =
        project.ports.length > 0
          ? `:${project.ports.join(",")}`
          : project.configuredPort
            ? `:${project.configuredPort}`
            : "";
      const modeTag = project.running ? (project.managed ? "managed" : "external") : "stopped";
      const urlText = project.primaryUrl ?? "";
      lines.push(
        `  ${dot} ${project.name.padEnd(34)} ${modeTag.padEnd(9)} ${portText.padEnd(13)} ${urlText}`,
      );

      const visibleWorktrees = runningOnly
        ? project.worktrees.filter((w) => w.running)
        : project.worktrees;
      for (const wt of visibleWorktrees) {
        const wDot = wt.running ? "●" : "○";
        const wPorts =
          wt.ports.length > 0 ? `:${wt.ports.join(",")}` : wt.configuredPort ? `:${wt.configuredPort}` : "";
        const wMode = wt.running ? (wt.managed ? "managed" : "external") : "stopped";
        const wUrl = wt.primaryUrl ?? "";
        lines.push(
          `    └─ ${wDot} ⎇ ${wt.name.padEnd(28)} ${wMode.padEnd(9)} ${wPorts.padEnd(13)} ${wUrl}`,
        );
      }
    }

    if (snap.state.unattachedPorts.length > 0) {
      lines.push("  Other listening ports:");
      for (const lp of snap.state.unattachedPorts) {
        const url = snap.config.domain
          ? `https://${lp.port}.${snap.config.domain}`
          : `https://${lp.port}.localhost`;
        lines.push(`    • :${String(lp.port).padEnd(6)} pid=${String(lp.pid).padEnd(7)} ${url}`);
      }
    }
  }

  return `${lines.join("\n").trimStart()}\n`;
}

function formatLogLine(line: { timestamp: string; stream: string; text: string }): string {
  const time = line.timestamp.slice(11, 19);
  const tag = line.stream === "stderr" ? "ERR" : line.stream === "system" ? "MPM" : "OUT";
  return `[${time} ${tag}] ${line.text}`;
}

export async function runCli(argv: string[] = hideBin(process.argv)): Promise<void> {
  await yargs(argv)
    .scriptName("mpm")
    .usage("$0 <command> [options]\n\nManage local and remote Mac dev servers, nested worktrees, live logs, and Caddy HTTPS aliases.")
    .parserConfiguration({ "strip-aliased": true, "strip-dashed": true })
    .command(
      ["status", "ls"],
      "Show projects, nested worktrees, URLs, and ports across connected machines",
      (y) =>
        y
          .option("machine", {
            alias: "m",
            type: "string",
            describe: "Machine name, 'local', or 'all' (default: all)",
          })
          .option("running", {
            alias: "r",
            type: "boolean",
            default: false,
            describe: "Show only running projects and worktrees",
          })
          .option("json", { type: "boolean", default: false, describe: "Print raw JSON" }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const snapshots = await client.fetchAllStates(args.machine);
        if (args.json) {
          console.log(JSON.stringify(snapshots, null, 2));
        } else {
          process.stdout.write(formatStatus(snapshots, args.running));
        }
      },
    )
    .command(
      "start <project>",
      "Start a project or worktree dev server",
      (y) =>
        y
          .positional("project", { type: "string", demandOption: true })
          .option("machine", { alias: "m", type: "string" })
          .option("worktree", { alias: "w", type: "string", describe: "Worktree branch, dir, or port" })
          .option("cmd", { type: "string", describe: "Override start command" }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const snapshots = await client.fetchAllStates(args.machine);
        const resolved = matchTargetInSnapshots(snapshots, args.project, {
          worktree: args.worktree,
          preferRunning: false,
          localMachineName: config.machineName,
        });
        const res = await client.postAction(resolved.machine, "/api/projects/start", {
          path: resolved.target.path,
          command: args.cmd,
        });
        console.log(
          `Started ${resolved.target.name}@${resolved.machine.name} (pid ${res.pid})${resolved.target.primaryUrl ? ` -> ${resolved.target.primaryUrl}` : ""}`,
        );
      },
    )
    .command(
      "stop <project>",
      "Stop a running project or worktree dev server (managed or external)",
      (y) =>
        y
          .positional("project", { type: "string", demandOption: true })
          .option("machine", { alias: "m", type: "string" })
          .option("worktree", { alias: "w", type: "string" }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const snapshots = await client.fetchAllStates(args.machine);
        const resolved = matchTargetInSnapshots(snapshots, args.project, {
          worktree: args.worktree,
          preferRunning: true,
          localMachineName: config.machineName,
        });
        const res = await client.postAction(resolved.machine, "/api/projects/stop", {
          path: resolved.target.path,
        });
        const pids = (res.stoppedPids as number[] | undefined) ?? [];
        console.log(
          pids.length > 0
            ? `Stopped ${resolved.target.name}@${resolved.machine.name} (pids: ${pids.join(", ")})`
            : `${resolved.target.name}@${resolved.machine.name} was not running`,
        );
      },
    )
    .command(
      "restart <project>",
      "Restart a project or worktree dev server under mpm management",
      (y) =>
        y
          .positional("project", { type: "string", demandOption: true })
          .option("machine", { alias: "m", type: "string" })
          .option("worktree", { alias: "w", type: "string" })
          .option("cmd", { type: "string" }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const snapshots = await client.fetchAllStates(args.machine);
        const resolved = matchTargetInSnapshots(snapshots, args.project, {
          worktree: args.worktree,
          preferRunning: true,
          localMachineName: config.machineName,
        });
        const res = await client.postAction(resolved.machine, "/api/projects/restart", {
          path: resolved.target.path,
          command: args.cmd,
        });
        console.log(
          `Restarted ${resolved.target.name}@${resolved.machine.name} (pid ${res.pid})${resolved.target.primaryUrl ? ` -> ${resolved.target.primaryUrl}` : ""}`,
        );
      },
    )
    .command(
      "logs <project>",
      "Show or follow live logs for a project or worktree on any machine",
      (y) =>
        y
          .positional("project", { type: "string", demandOption: true })
          .option("machine", { alias: "m", type: "string" })
          .option("worktree", { alias: "w", type: "string" })
          .option("follow", { alias: "f", type: "boolean", default: false })
          .option("lines", { alias: "n", type: "number", default: 100 }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const snapshots = await client.fetchAllStates(args.machine);
        const resolved = matchTargetInSnapshots(snapshots, args.project, {
          worktree: args.worktree,
          preferRunning: true,
          localMachineName: config.machineName,
        });

        if (args.follow) {
          const ac = new AbortController();
          process.on("SIGINT", () => ac.abort());
          process.on("SIGTERM", () => ac.abort());
          try {
            await client.streamLogs(
              resolved.machine,
              resolved.target.path,
              args.lines,
              (line) => console.log(formatLogLine(line)),
              ac.signal,
            );
          } catch (error) {
            if (!ac.signal.aborted) throw error;
          }
          return;
        }

        const res = await client.fetchLogs(resolved.machine, resolved.target.path, args.lines);
        if (res.lines.length === 0) {
          console.log(
            resolved.target.running && !resolved.target.managed
              ? `No captured logs for ${resolved.target.name}@${resolved.machine.name} (started externally; run \`mpm restart ${args.project} -m ${resolved.machine.name}\` to capture logs).`
              : `No logs yet for ${resolved.target.name}@${resolved.machine.name}.`,
          );
          return;
        }
        for (const line of res.lines) console.log(formatLogLine(line));
      },
    )
    .command(
      "open <project>",
      "Open a project or worktree URL in the browser",
      (y) =>
        y
          .positional("project", { type: "string", demandOption: true })
          .option("machine", { alias: "m", type: "string" })
          .option("worktree", { alias: "w", type: "string" })
          .option("local", { type: "boolean", default: false, describe: "Prefer .localhost URL" }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const snapshots = await client.fetchAllStates(args.machine);
        const resolved = matchTargetInSnapshots(snapshots, args.project, {
          worktree: args.worktree,
          preferRunning: true,
          localMachineName: config.machineName,
        });
        const url = args.local
          ? resolved.target.urls.find((u) => u.endsWith(".localhost")) ?? resolved.target.primaryUrl
          : resolved.target.primaryUrl;
        if (!url) throw new Error(`No URL known for ${resolved.target.name}.`);
        Bun.spawnSync(["/usr/bin/open", url]);
        console.log(`Opened ${url}`);
      },
    )
    .command(
      "alias <action>",
      "List, set, remove, or allocate project port aliases",
      (y) =>
        y
          .command(
            ["list", "ls"],
            "List configured aliases",
            (sub) =>
              sub
                .option("machine", { alias: "m", type: "string", default: "local" })
                .option("json", { type: "boolean", default: false }),
            async (args) => {
              const config = loadConfig();
              if (args.machine === "local") {
                const localAliases = loadAliases();
                if (args.json) {
                  console.log(JSON.stringify(localAliases, null, 2));
                } else {
                  for (const a of localAliases) console.log(`${a.name} -> ${a.port}`);
                }
                return;
              }
              const client = new MpmClient(config);
              const snaps = await client.fetchAllStates(args.machine);
              if (args.json) {
                console.log(
                  JSON.stringify(
                    snaps.map((s) => ({
                      machine: s.config.name,
                      reachable: s.reachable,
                      aliases: s.state?.aliases ?? [],
                    })),
                    null,
                    2,
                  ),
                );
                return;
              }
              for (const snap of snaps) {
                console.log(`[${snap.config.name}]${snap.reachable ? "" : " (offline)"}`);
                for (const a of snap.state?.aliases ?? []) {
                  const host = snap.config.domain
                    ? `https://${a.name}.${snap.config.domain}`
                    : `https://${a.name}.localhost`;
                  console.log(`  ${a.name} -> ${a.port}  (${host})`);
                }
              }
            },
          )
          .command(
            "set <name> <port>",
            "Set an alias -> port mapping and gracefully reload Caddy",
            (sub) =>
              sub
                .positional("name", { type: "string", demandOption: true })
                .positional("port", { type: "number", demandOption: true })
                .option("machine", {
                  alias: "m",
                  type: "string",
                  default: "all",
                  describe: "Machine name, 'local', or 'all' (default: all)",
                })
                .option("project", { type: "string", describe: "Optional project directory path" }),
            async (args) => {
              const name = validateAliasName(args.name);
              const port = validatePort(args.port);
              const config = loadConfig();
              const machines =
                args.machine === "all"
                  ? config.machines
                  : args.machine === "local"
                    ? config.machines.filter((m) => m.name === config.machineName)
                    : config.machines.filter((m) => m.name === args.machine);

              if (machines.length === 0) {
                throw new Error(`Unknown machine "${args.machine}".`);
              }

              const secrets = loadRepoSecrets();
              const client = secrets.MPM_API_TOKEN ? new MpmClient(config, secrets.MPM_API_TOKEN) : undefined;

              for (const machine of machines) {
                const isLocal = machine.name === config.machineName;
                if (isLocal) {
                  // Always update local store directly so alias set works even if daemon isn't running yet.
                  const existing = loadAliases().filter((a) => a.name !== name);
                  existing.push({ name, port, ...(args.project ? { projectPath: args.project } : {}) });
                  saveAliases(existing);
                  const reloaded = await reloadCaddy(config, existing, Boolean(secrets.CLOUDFLARE_API_TOKEN));
                  console.log(
                    `[${machine.name}] ${name} -> ${port}${reloaded.reloaded ? " (caddy reloaded)" : " (saved; caddy not running)"}`,
                  );
                } else if (client) {
                  try {
                    const res = await client.setAlias(machine, name, port, args.project);
                    console.log(
                      `[${machine.name}] ${res.alias.name} -> ${res.alias.port}${res.caddy?.reloaded ? " (caddy reloaded)" : ""}`,
                    );
                  } catch (error) {
                    console.error(
                      `[${machine.name}] skipped (${error instanceof Error ? error.message : String(error)})`,
                    );
                  }
                }
              }
            },
          )
          .command(
            "rename <old> <new>",
            "Rename an existing alias (or port alias) and gracefully reload Caddy",
            (sub) =>
              sub
                .positional("old", { type: "string", demandOption: true })
                .positional("new", { type: "string", demandOption: true })
                .option("port", { type: "number", describe: "Optional new port number" })
                .option("project-name", {
                  type: "string",
                  describe: "Bind renamed alias to a project name across machines",
                })
                .option("machine", { alias: "m", type: "string", default: "all" }),
            async (args) => {
              const newName = validateAliasName(args.new);
              const oldIsPort = /^\d+$/.test(args.old.trim());
              const oldName = oldIsPort ? undefined : validateAliasName(args.old);
              const explicitPort =
                args.port !== undefined
                  ? validatePort(args.port)
                  : oldIsPort
                    ? validatePort(Number(args.old.trim()))
                    : undefined;
              const config = loadConfig();
              const secrets = loadRepoSecrets();
              const client = secrets.MPM_API_TOKEN
                ? new MpmClient(config, secrets.MPM_API_TOKEN)
                : undefined;
              const localPrev = oldName
                ? loadAliases().find((a) => a.name === oldName)
                : undefined;
              const resolvedProjectName =
                args.projectName ??
                localPrev?.projectName ??
                (localPrev?.projectPath ? path.basename(localPrev.projectPath) : undefined);
              const machines =
                args.machine === "all"
                  ? config.machines
                  : args.machine === "local"
                    ? config.machines.filter((m) => m.name === config.machineName)
                    : config.machines.filter((m) => m.name === args.machine);

              for (const machine of machines) {
                if (machine.name === config.machineName) {
                  try {
                    const result = applyAliasRename(loadAliases(), {
                      oldName,
                      newName,
                      port: explicitPort,
                      projectName: resolvedProjectName,
                    });
                    saveAliases(result.aliases);
                    const reloaded = await reloadCaddy(
                      config,
                      result.aliases,
                      Boolean(secrets.CLOUDFLARE_API_TOKEN),
                    );
                    console.log(
                      `[${machine.name}] ${oldName ?? `:${result.entry.port}`} -> ${result.entry.name} (:${result.entry.port})${reloaded.reloaded ? " (caddy reloaded)" : ""}`,
                    );
                  } catch (error) {
                    console.error(
                      `[${machine.name}] skipped (${error instanceof Error ? error.message : String(error)})`,
                    );
                  }
                } else if (client) {
                  try {
                    const res = await client.renameAlias(machine, {
                      oldName,
                      newName,
                      port: explicitPort ?? localPrev?.port,
                      projectName: resolvedProjectName,
                    });
                    console.log(
                      `[${machine.name}] ${oldName ?? `:${res.alias.port}`} -> ${res.alias.name} (:${res.alias.port})${res.caddy?.reloaded ? " (caddy reloaded)" : ""}`,
                    );
                  } catch (error) {
                    console.error(
                      `[${machine.name}] skipped (${error instanceof Error ? error.message : String(error)})`,
                    );
                  }
                }
              }
            },
          )
          .command(
            ["rm <name>", "remove <name>"],
            "Remove an alias and gracefully reload Caddy",
            (sub) =>
              sub
                .positional("name", { type: "string", demandOption: true })
                .option("machine", { alias: "m", type: "string", default: "all" }),
            async (args) => {
              const name = validateAliasName(args.name);
              const config = loadConfig();
              const secrets = loadRepoSecrets();
              const client = secrets.MPM_API_TOKEN ? new MpmClient(config, secrets.MPM_API_TOKEN) : undefined;
              const machines =
                args.machine === "all"
                  ? config.machines
                  : args.machine === "local"
                    ? config.machines.filter((m) => m.name === config.machineName)
                    : config.machines.filter((m) => m.name === args.machine);

              for (const machine of machines) {
                if (machine.name === config.machineName) {
                  const existing = loadAliases();
                  const remaining = existing.filter((a) => a.name !== name);
                  if (remaining.length !== existing.length) {
                    saveAliases(remaining);
                    await reloadCaddy(config, remaining, Boolean(secrets.CLOUDFLARE_API_TOKEN));
                    console.log(`[${machine.name}] removed ${name}`);
                  } else {
                    console.log(`[${machine.name}] ${name} not present`);
                  }
                } else if (client) {
                  try {
                    const res = await client.removeAlias(machine, name);
                    console.log(`[${machine.name}] ${res.removed ? `removed ${name}` : `${name} not present`}`);
                  } catch (error) {
                    console.error(
                      `[${machine.name}] skipped (${error instanceof Error ? error.message : String(error)})`,
                    );
                  }
                }
              }
            },
          )
          .command(
            "next-port",
            "Print the next free 10-port project slot across configured machines",
            (sub) => sub.option("machine", { alias: "m", type: "string", default: "all" }),
            async (args) => {
              const config = loadConfig();
              const allAliases = [...loadAliases()];
              const secrets = loadRepoSecrets();
              if (args.machine !== "local" && secrets.MPM_API_TOKEN) {
                const client = new MpmClient(config, secrets.MPM_API_TOKEN);
                const snaps = await client.fetchAllStates(args.machine);
                for (const snap of snaps) {
                  if (snap.reachable && snap.state) allAliases.push(...snap.state.aliases);
                }
              }
              console.log(String(nextAvailablePort(allAliases)));
            },
          )
          .demandCommand(1, "Choose list, set, rename, rm, or next-port."),
      () => {},
    )
    .command(
      "machines <action>",
      "Manage connected Mac machines",
      (y) =>
        y
          .command(
            ["list", "ls"],
            "List configured machines",
            (sub) => sub.option("json", { type: "boolean", default: false }),
            (args) => {
              const config = loadConfig();
              if (args.json) {
                console.log(JSON.stringify(config.machines, null, 2));
                return;
              }
              for (const m of config.machines) {
                const localTag = m.name === config.machineName ? " (local)" : "";
                console.log(
                  `${m.name}${localTag}\t${m.domain ?? "-"}\t${m.tailscaleIp ?? "-"}\t:${m.daemonPort}`,
                );
              }
            },
          )
          .command(
            "add <name>",
            "Add or update a peer machine",
            (sub) =>
              sub
                .positional("name", { type: "string", demandOption: true })
                .option("domain", { type: "string", describe: "Machine domain, e.g. devbox.stf.lol" })
                .option("ip", { type: "string", describe: "Tailscale IPv4 address" })
                .option("port", { type: "number", default: DEFAULT_DAEMON_PORT }),
            (args) => {
              const config = loadConfig();
              const name = sanitizeMachineName(args.name);
              const domain = args.domain ?? (config.baseDomain ? `${name}.${config.baseDomain}` : undefined);
              const idx = config.machines.findIndex((m) => m.name === name);
              const entry: MachineConfig = {
                name,
                domain,
                tailscaleIp: args.ip,
                daemonPort: args.port,
              };
              if (idx >= 0) config.machines[idx] = { ...config.machines[idx]!, ...entry };
              else config.machines.push(entry);
              saveConfig(config);
              console.log(`Saved machine ${name} (${domain ?? args.ip ?? "local"}).`);
            },
          )
          .command(
            ["rm <name>", "remove <name>"],
            "Remove a peer machine from config",
            (sub) => sub.positional("name", { type: "string", demandOption: true }),
            (args) => {
              const config = loadConfig();
              const name = sanitizeMachineName(args.name);
              if (name === config.machineName) {
                throw new Error(`Cannot remove local machine "${name}".`);
              }
              config.machines = config.machines.filter((m) => m.name !== name);
              saveConfig(config);
              console.log(`Removed machine ${name}.`);
            },
          )
          .command("check", "Ping all configured machines", {}, async () => {
            const config = loadConfig();
            const client = new MpmClient(config);
            const snaps = await client.fetchAllStates("all");
            for (const snap of snaps) {
              const tag = snap.reachable
                ? `OK (${snap.latencyMs}ms, caddy=${snap.state?.machine.caddyRunning ? "ok" : "down"})`
                : `FAIL (${snap.error})`;
              console.log(`${snap.config.name.padEnd(16)} ${tag}`);
            }
          })
          .demandCommand(1, "Choose list, add, rm, or check."),
      () => {},
    )
    .command(
      "setup",
      "Configure this Mac, install plugin-enabled Caddy, ensure Cloudflare DNS, and load LaunchAgents",
      (y) =>
        y
          .option("machine", { alias: "m", type: "string", describe: "Short name for this Mac (e.g. mbp, devbox)" })
          .option("domain", { alias: "d", type: "string", describe: "Base domain (e.g. stf.lol)" })
          .option("tailscale-ip", { type: "string", describe: "Override auto-detected Tailscale IPv4" })
          .option("peer", {
            type: "array",
            string: true,
            describe: "Peer machine spec: name=ip or name=domain:ip (repeatable)",
          })
          .option("skip-dns", { type: "boolean", default: false })
          .option("skip-services", { type: "boolean", default: false }),
      async (args) => {
        await runSetup({
          machineName: args.machine,
          baseDomain: args.domain,
          tailscaleIp: args.tailscaleIp,
          peers: args.peer as string[] | undefined,
          skipDns: args.skipDns,
          skipServices: args.skipServices,
        });
      },
    )
    .command("uninstall-services", "Unload and remove launchd services on this Mac", {}, () => {
      uninstallLaunchAgents();
      console.log("Unloaded mac-project-manager LaunchAgents.");
    })
    .command("daemon", "Run the mpm HTTP/SSE daemon in the foreground", {}, async () => {
      await runDaemon();
    })
    .command(
      "auto-stop [duration]",
      `Get or set idle auto-stop timeout (${AUTO_STOP_IDLE_OPTIONS.join(", ")})`,
      (y) =>
        y
          .positional("duration", {
            type: "string",
            describe: `Idle timeout (${AUTO_STOP_IDLE_OPTIONS.join(", ")})`,
          })
          .option("machine", {
            alias: "m",
            type: "string",
            describe: "Target machine name, 'local', or 'all' (default: local)",
          }),
      async (args) => {
        const config = loadConfig();
        const client = new MpmClient(config);
        const selector = args.machine ?? "local";
        if (!args.duration) {
          const snaps = await client.fetchAllStates(selector);
          for (const snap of snaps) {
            const value = snap.reachable
              ? (snap.state?.machine.autoStopIdle ?? "unknown")
              : `OFFLINE (${snap.error})`;
            console.log(`${snap.config.name.padEnd(16)} ${value}`);
          }
          return;
        }
        const validated = validateAutoStopIdle(args.duration);
        const machines = client.resolveMachines(selector);
        for (const machine of machines) {
          const res = await client.setAutoStopIdle(machine, validated);
          console.log(`${machine.name.padEnd(16)} auto-stop -> ${res.autoStopIdle}`);
        }
      },
    )
    .command(
      "app",
      "Build (if needed) and launch the MacProjectManager menu bar app",
      (y) => y.option("rebuild", { type: "boolean", default: false }),
      (args) => {
        const buildScript = path.join(REPO_ROOT, "app", "scripts", "build-app.sh");
        const runScript = path.join(REPO_ROOT, "app", "scripts", "run.sh");
        if (!existsSync(runScript)) {
          throw new Error(`App launcher not found at ${runScript}`);
        }
        if (args.rebuild) {
          const build = Bun.spawnSync([buildScript], { cwd: path.join(REPO_ROOT, "app"), stdio: ["inherit", "inherit", "inherit"] });
          if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
        }
        const run = Bun.spawnSync([runScript], { cwd: path.join(REPO_ROOT, "app"), stdio: ["inherit", "inherit", "inherit"] });
        if (run.exitCode !== 0) process.exit(run.exitCode ?? 1);
      },
    )
    .demandCommand(1, "Specify a command. Run `mpm --help` for usage.")
    .strict()
    .recommendCommands()
    .parseAsync();
}

if (import.meta.main) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
