import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  caddyLocalRootCaPath,
  checkCaddyHealth,
  ensureCaddyBinary,
  ensureCloudflareWildcardDns,
  localMachineDomain,
  reloadCaddy,
  writeCaddyfile,
} from "./caddy.ts";
import {
  allowedViteHosts,
  CADDY_BIN_PATH,
  CADDY_LAUNCHD_LABEL,
  CADDYFILE_PATH,
  CONFIG_PATH,
  DAEMON_LAUNCHD_LABEL,
  DATA_DIR,
  DEFAULT_DAEMON_PORT,
  loadAliases,
  loadConfig,
  loadRepoSecrets,
  LOGS_DIR,
  REPO_ROOT,
  sanitizeMachineName,
  saveConfig,
  STANDARD_PATH,
} from "./config.ts";
import type { MachineConfig, MpmConfig } from "./types.ts";

const ZSHENV_START = "# mac-project-manager:start";
const ZSHENV_END = "# mac-project-manager:end";

export function detectTailscaleIp(): string | undefined {
  const candidates = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  const bin = candidates.find(existsSync) ?? Bun.which("tailscale");
  if (!bin) return undefined;
  const result = Bun.spawnSync([bin, "ip", "-4"], { stdout: "pipe", stderr: "ignore" });
  if (result.exitCode !== 0) return undefined;
  const ip = result.stdout.toString("utf8").trim().split("\n")[0]?.trim();
  return ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : undefined;
}

export function installBinWrappers(): string[] {
  const binDir = path.join(homedir(), "bin");
  mkdirSync(binDir, { recursive: true });
  const cliPath = path.join(REPO_ROOT, "src", "cli.ts");
  const script = [
    "#!/bin/sh",
    `export PATH="${STANDARD_PATH}:$PATH"`,
    `exec bun --no-env-file '${cliPath}' "$@"`,
    "",
  ].join("\n");

  const installed: string[] = [];
  for (const name of ["mpm", "mac-project-manager"]) {
    const target = path.join(binDir, name);
    writeFileSync(target, script, { encoding: "utf8", mode: 0o755 });
    chmodSync(target, 0o755);
    installed.push(target);
  }
  return installed;
}

export function updateZshenvViteHosts(hosts: string[]): { path: string; updated: boolean } {
  const zshenvPath = path.join(homedir(), ".zshenv");
  const existing = existsSync(zshenvPath) ? readFileSync(zshenvPath, "utf8") : "";
  const block =
    hosts.length > 0
      ? [
          ZSHENV_START,
          `export __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS="${hosts.join(",")}"`,
          ZSHENV_END,
        ].join("\n")
      : "";

  const startIdx = existing.indexOf(ZSHENV_START);
  const endIdx = existing.indexOf(ZSHENV_END);
  let next: string;
  if (startIdx >= 0 && endIdx > startIdx) {
    const afterEnd = endIdx + ZSHENV_END.length;
    next = block
      ? `${existing.slice(0, startIdx)}${block}${existing.slice(afterEnd)}`
      : `${existing.slice(0, startIdx).trimEnd()}\n${existing.slice(afterEnd).trimStart()}`;
  } else if (block) {
    const trimmed = existing.trimEnd();
    next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  } else {
    next = existing;
  }

  if (next === existing) return { path: zshenvPath, updated: false };
  writeFileSync(zshenvPath, next, "utf8");
  return { path: zshenvPath, updated: true };
}

function buildPlist(options: {
  label: string;
  program: string;
  stdoutPath: string;
  stderrPath: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${options.label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${options.program}</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${STANDARD_PATH}</string>
		<key>HOME</key>
		<string>${homedir()}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${options.stdoutPath}</string>
	<key>StandardErrorPath</key>
	<string>${options.stderrPath}</string>
</dict>
</plist>
`;
}

function writeServiceWrappers(): { caddyRunner: string; daemonRunner: string } {
  const binDir = path.join(DATA_DIR, "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(LOGS_DIR, { recursive: true });

  const caddyRunner = path.join(binDir, "run-caddy.sh");
  const daemonRunner = path.join(binDir, "run-daemon.sh");
  const cliPath = path.join(REPO_ROOT, "src", "cli.ts");

  writeFileSync(
    caddyRunner,
    [
      "#!/bin/sh",
      "set -eu",
      `export PATH="${STANDARD_PATH}:$PATH"`,
      `cd '${REPO_ROOT}'`,
      `exec env-manager run -- '${CADDY_BIN_PATH}' run --config '${CADDYFILE_PATH}' --adapter caddyfile`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
  chmodSync(caddyRunner, 0o755);

  writeFileSync(
    daemonRunner,
    [
      "#!/bin/sh",
      "set -eu",
      `export PATH="${STANDARD_PATH}:$PATH"`,
      `cd '${REPO_ROOT}'`,
      `exec env-manager run -- bun --no-env-file '${cliPath}' daemon`,
      "",
    ].join("\n"),
    { encoding: "utf8", mode: 0o755 },
  );
  chmodSync(daemonRunner, 0o755);

  return { caddyRunner, daemonRunner };
}

function reloadLaunchAgent(label: string, plistPath: string): void {
  const uid = process.getuid?.() ?? 501;
  const domainTarget = `gui/${uid}`;
  const serviceTarget = `${domainTarget}/${label}`;
  Bun.spawnSync(["/bin/launchctl", "bootout", serviceTarget], {
    stdout: "ignore",
    stderr: "ignore",
  });
  // launchctl bootout tears down asynchronously; wait briefly until the job is gone before bootstrapping.
  for (let i = 0; i < 20; i++) {
    const probe = Bun.spawnSync(["/bin/launchctl", "print", serviceTarget], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (probe.exitCode !== 0) break;
    Bun.sleepSync(150);
  }
  const boot = Bun.spawnSync(["/bin/launchctl", "bootstrap", domainTarget, plistPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (boot.exitCode !== 0) {
    const load = Bun.spawnSync(["/bin/launchctl", "load", "-w", plistPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (load.exitCode !== 0) {
      throw new Error(
        `launchctl failed for ${label}: ${boot.stderr.toString("utf8").trim()} / ${load.stderr.toString("utf8").trim()}`,
      );
    }
  }
  Bun.spawnSync(["/bin/launchctl", "kickstart", "-k", serviceTarget], {
    stdout: "ignore",
    stderr: "ignore",
  });
}

export function installLaunchAgents(): { caddyPlist: string; daemonPlist: string } {
  const agentsDir = path.join(homedir(), "Library", "LaunchAgents");
  mkdirSync(agentsDir, { recursive: true });
  const { caddyRunner, daemonRunner } = writeServiceWrappers();

  const caddyPlist = path.join(agentsDir, `${CADDY_LAUNCHD_LABEL}.plist`);
  const daemonPlist = path.join(agentsDir, `${DAEMON_LAUNCHD_LABEL}.plist`);

  writeFileSync(
    caddyPlist,
    buildPlist({
      label: CADDY_LAUNCHD_LABEL,
      program: caddyRunner,
      stdoutPath: path.join(LOGS_DIR, "caddy.out.log"),
      stderrPath: path.join(LOGS_DIR, "caddy.err.log"),
    }),
    "utf8",
  );

  writeFileSync(
    daemonPlist,
    buildPlist({
      label: DAEMON_LAUNCHD_LABEL,
      program: daemonRunner,
      stdoutPath: path.join(LOGS_DIR, "daemon.out.log"),
      stderrPath: path.join(LOGS_DIR, "daemon.err.log"),
    }),
    "utf8",
  );

  reloadLaunchAgent(CADDY_LAUNCHD_LABEL, caddyPlist);
  reloadLaunchAgent(DAEMON_LAUNCHD_LABEL, daemonPlist);

  return { caddyPlist, daemonPlist };
}

export function uninstallLaunchAgents(): void {
  const uid = process.getuid?.() ?? 501;
  const agentsDir = path.join(homedir(), "Library", "LaunchAgents");
  for (const label of [CADDY_LAUNCHD_LABEL, DAEMON_LAUNCHD_LABEL]) {
    const plist = path.join(agentsDir, `${label}.plist`);
    Bun.spawnSync(["/bin/launchctl", "bootout", `gui/${uid}/${label}`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    if (existsSync(plist)) unlinkSync(plist);
  }
}

export interface SetupOptions {
  machineName?: string;
  baseDomain?: string;
  tailscaleIp?: string;
  peers?: string[];
  skipDns?: boolean;
  skipServices?: boolean;
}

export function parsePeerSpec(spec: string, baseDomain?: string): MachineConfig {
  const [namePart, rest = ""] = spec.split("=");
  const name = sanitizeMachineName(namePart ?? "");
  if (!name) throw new Error(`Invalid --peer "${spec}". Expected name=ip or name=domain:ip.`);
  let domain: string | undefined = baseDomain ? `${name}.${baseDomain}` : undefined;
  let tailscaleIp: string | undefined;
  if (rest) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(rest)) {
      tailscaleIp = rest;
    } else if (rest.includes(":")) {
      const [d, ip] = rest.split(":");
      if (d) domain = d;
      if (ip) tailscaleIp = ip;
    } else {
      domain = rest;
    }
  }
  return { name, domain, tailscaleIp, daemonPort: DEFAULT_DAEMON_PORT };
}

export async function runSetup(options: SetupOptions): Promise<void> {
  const isFirstSetup = !existsSync(CONFIG_PATH);
  const config: MpmConfig = loadConfig();
  if (isFirstSetup) {
    config.machines = [];
  }

  if (options.machineName) {
    config.machineName = sanitizeMachineName(options.machineName);
  }
  if (options.baseDomain) {
    config.baseDomain = options.baseDomain.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  }

  const detectedIp = options.tailscaleIp ?? detectTailscaleIp();
  const localDomain = config.baseDomain ? `${config.machineName}.${config.baseDomain}` : undefined;

  const upsertMachine = (entry: MachineConfig) => {
    const idx = config.machines.findIndex((m) => m.name === entry.name);
    if (idx >= 0) {
      config.machines[idx] = { ...config.machines[idx]!, ...entry };
    } else {
      config.machines.push(entry);
    }
  };

  upsertMachine({
    name: config.machineName,
    domain: localDomain,
    tailscaleIp: detectedIp,
    daemonPort: config.daemonPort,
  });

  for (const peerSpec of options.peers ?? []) {
    upsertMachine(parsePeerSpec(peerSpec, config.baseDomain));
  }

  // Keep local machine first for clean display order.
  config.machines.sort((a, b) => {
    if (a.name === config.machineName) return -1;
    if (b.name === config.machineName) return 1;
    return a.name.localeCompare(b.name);
  });

  saveConfig(config);
  console.log(`Saved config for "${config.machineName}" (${localDomain ?? "localhost-only"}).`);

  const wrappers = installBinWrappers();
  console.log(`Installed CLI wrappers: ${wrappers.join(", ")}`);

  const caddyPath = await ensureCaddyBinary();
  console.log(`Caddy ready with Cloudflare DNS plugin: ${caddyPath}`);

  const secrets = loadRepoSecrets();
  const hasCfToken = Boolean(secrets.CLOUDFLARE_API_TOKEN);

  if (!options.skipDns && config.baseDomain && detectedIp && hasCfToken) {
    const dns = await ensureCloudflareWildcardDns({
      baseDomain: config.baseDomain,
      machineName: config.machineName,
      targetIp: detectedIp,
      apiToken: secrets.CLOUDFLARE_API_TOKEN!,
    });
    console.log(`Cloudflare DNS: ${dns.action} A ${dns.recordName} -> ${dns.targetIp} (DNS-only)`);
  } else if (!options.skipDns && config.baseDomain && !hasCfToken) {
    console.log("Skipping Cloudflare DNS setup: CLOUDFLARE_API_TOKEN is not configured.");
  }

  const aliases = loadAliases();
  writeCaddyfile(config, aliases, hasCfToken);
  console.log(`Wrote Caddyfile: ${CADDYFILE_PATH} (${aliases.length} aliases)`);

  const viteHosts = allowedViteHosts(config);
  const zshenv = updateZshenvViteHosts(viteHosts);
  console.log(
    `${zshenv.updated ? "Updated" : "Verified"} ${zshenv.path} (__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=${viteHosts.join(",") || "<none>"})`,
  );

  if (!options.skipServices) {
    if (!secrets.MPM_API_TOKEN) {
      throw new Error(
        "MPM_API_TOKEN is missing. Configure it via `env-manager` in ~/code/mac-project-manager before starting services.",
      );
    }
    const { caddyPlist, daemonPlist } = installLaunchAgents();
    console.log(`Installed LaunchAgents:\n  ${caddyPlist}\n  ${daemonPlist}`);

    // Wait briefly for Caddy and daemon to bind.
    let caddyOk = false;
    let daemonOk = false;
    for (let i = 0; i < 20; i++) {
      if (!caddyOk) {
        caddyOk = (await checkCaddyHealth()).running;
      }
      if (!daemonOk) {
        try {
          const res = await fetch(`http://127.0.0.1:${config.daemonPort}/healthz`, {
            signal: AbortSignal.timeout(500),
          });
          daemonOk = res.ok;
        } catch {
          daemonOk = false;
        }
      }
      if (caddyOk && daemonOk) break;
      await Bun.sleep(250);
    }

    if (caddyOk) {
      await reloadCaddy(config, aliases, hasCfToken);
    }

    console.log(`Health: caddy=${caddyOk ? "running" : "NOT running"}, daemon=${daemonOk ? "running" : "NOT running"}`);
    if (!caddyOk) {
      console.log(`  Check ${path.join(LOGS_DIR, "caddy.err.log")}`);
    }
    if (!daemonOk) {
      console.log(`  Check ${path.join(LOGS_DIR, "daemon.err.log")}`);
    }

    const rootCa = caddyLocalRootCaPath();
    if (existsSync(rootCa)) {
      console.log(
        `Local *.localhost CA cert: ${rootCa}\n  (To trust *.localhost once: sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${rootCa}")`,
      );
    }
  }

  const domain = localMachineDomain(config);
  if (domain) {
    console.log(`Ready: https://<alias-or-port>.${domain} and https://<alias-or-port>.localhost`);
  }
}
