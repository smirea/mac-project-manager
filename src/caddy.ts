import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  ACCESS_LOG_PATH,
  CADDY_BIN_PATH,
  CADDYFILE_PATH,
  CONFIG_DIR,
  DEFAULT_DAEMON_PORT,
  LOGS_DIR,
} from "./config.ts";
import type { AliasEntry, MpmConfig } from "./types.ts";

export const CADDY_ADMIN_PORT = 2019;
export const CADDY_ADMIN_URL = `http://127.0.0.1:${CADDY_ADMIN_PORT}`;

const VALID_DEV_PORT_REGEX = "^([1-9]\\d{3}|[1-5]\\d{4}|6[0-4]\\d{3}|65[0-4]\\d{2}|655[0-2]\\d|6553[0-5])$";

export interface RenderCaddyfileOptions {
  domain?: string;
  daemonPort: number;
  aliases: AliasEntry[];
  useCloudflareTls: boolean;
  extraHosts?: Record<string, string>;
  accessLogPath?: string;
}

export function subdomainLabelIndex(domain: string): number {
  return domain.split(".").filter(Boolean).length;
}

export function renderCaddyfile(options: RenderCaddyfileOptions): string {
  const { domain, daemonPort, aliases, useCloudflareTls, extraHosts, accessLogPath } = options;
  const sortedAliases = [...aliases].sort((a, b) => a.name.localeCompare(b.name));

  const mapLines: string[] = [
    `\t\t${CADDY_ADMIN_PORT} ""`,
    `\t\t${daemonPort} ""`,
    ...sortedAliases.map((entry) => `\t\t${entry.name} 127.0.0.1:${entry.port}`),
    `\t\t~${VALID_DEV_PORT_REGEX} 127.0.0.1:\${1}`,
  ];

  const blocks: string[] = [
    [
      "{",
      `\tadmin 127.0.0.1:${CADDY_ADMIN_PORT}`,
      "\tskip_install_trust",
      "\ton_demand_tls {",
      `\t\task http://127.0.0.1:${daemonPort}/internal/caddy-ask`,
      "\t}",
      "\tpki {",
      "\t\tca local {",
      '\t\t\tname "Mac Project Manager Local CA"',
      "\t\t}",
      "\t}",
      "}",
    ].join("\n"),
    ...(accessLogPath
      ? [
          [
            "(mpm_access_log) {",
            "\tlog {",
            `\t\toutput file ${JSON.stringify(accessLogPath)} {`,
            "\t\t\troll_size 5mb",
            "\t\t\troll_keep 1",
            "\t\t}",
            "\t\tformat json",
            "\t}",
            "}",
          ].join("\n"),
        ]
      : []),
    [
      "(mpm_routes) {",
      "\tmap {args[0]} {upstream} {",
      ...mapLines,
      "\t}",
      "",
      '\t@mapped expression `{upstream} != ""`',
      "\thandle @mapped {",
      "\t\treverse_proxy {upstream} {",
      "\t\t\theader_up Host {upstream_hostport}",
      "\t\t\theader_up X-Forwarded-Host {host}",
      "\t\t}",
      "\t}",
      "",
      '\trespond "No route configured for {host}" 404',
      "}",
    ].join("\n"),
  ];

  if (domain && useCloudflareTls) {
    const labelIdx = subdomainLabelIndex(domain);
    blocks.push(
      [
        `*.${domain} {`,
        ...(accessLogPath ? ["\timport mpm_access_log"] : []),
        "\ttls {",
        "\t\tdns cloudflare {env.CLOUDFLARE_API_TOKEN}",
        "\t\tresolvers 1.1.1.1 1.0.0.1",
        "\t}",
        `\t@mpm host _mpm.${domain}`,
        "\thandle @mpm {",
        `\t\treverse_proxy 127.0.0.1:${daemonPort}`,
        "\t}",
        "\thandle {",
        `\t\timport mpm_routes {labels.${labelIdx}}`,
        "\t}",
        "}",
      ].join("\n"),
    );
  }

  for (const [host, upstream] of Object.entries(extraHosts ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const tlsLines = host.endsWith(".ts.net")
      ? ["\ttls {", "\t\tget_certificate tailscale", "\t}"]
      : ["\ttls internal"];
    blocks.push(
      [`${host} {`, ...tlsLines, `\treverse_proxy ${upstream}`, "}"].join("\n"),
    );
  }

  // On-demand per-host leaf certs for *.localhost avoid browser rejection of *.tld wildcards.
  blocks.push(
    [
      "http://*.localhost {",
      "\tredir https://{host}{uri} 308",
      "}",
    ].join("\n"),
    [
      "https:// {",
      ...(accessLogPath ? ["\timport mpm_access_log"] : []),
      "\ttls internal {",
      "\t\ton_demand",
      "\t}",
      "\t@mpm host _mpm.localhost",
      "\thandle @mpm {",
      `\t\treverse_proxy 127.0.0.1:${daemonPort}`,
      "\t}",
      "\t@localhost host *.localhost",
      "\thandle @localhost {",
      "\t\timport mpm_routes {labels.1}",
      "\t}",
      '\trespond "Unknown host {host}" 404',
      "}",
    ].join("\n"),
  );

  return `${blocks.join("\n\n")}\n`;
}

export function localMachineDomain(config: MpmConfig): string | undefined {
  const local = config.machines.find((m) => m.name === config.machineName);
  if (local?.domain) return local.domain;
  if (config.baseDomain) return `${config.machineName}.${config.baseDomain}`;
  return undefined;
}

export function writeCaddyfile(
  config: MpmConfig,
  aliases: AliasEntry[],
  useCloudflareTls = true,
): string {
  mkdirSync(LOGS_DIR, { recursive: true });
  const domain = localMachineDomain(config);
  const content = renderCaddyfile({
    domain,
    daemonPort: config.daemonPort ?? DEFAULT_DAEMON_PORT,
    aliases,
    useCloudflareTls: Boolean(domain && useCloudflareTls),
    extraHosts: config.extraHosts,
    accessLogPath: ACCESS_LOG_PATH,
  });
  mkdirSync(CONFIG_DIR, { recursive: true });
  const tmpPath = `${CADDYFILE_PATH}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, CADDYFILE_PATH);
  return content;
}

export async function checkCaddyHealth(): Promise<{ running: boolean; error?: string }> {
  try {
    const res = await fetch(`${CADDY_ADMIN_URL}/config/`, {
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return { running: false, error: `Caddy admin returned ${res.status}` };
    return { running: true };
  } catch (error) {
    return {
      running: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function reloadCaddy(
  config: MpmConfig,
  aliases: AliasEntry[],
  useCloudflareTls = true,
): Promise<{ reloaded: boolean; error?: string }> {
  const content = writeCaddyfile(config, aliases, useCloudflareTls);
  try {
    const res = await fetch(`${CADDY_ADMIN_URL}/load`, {
      method: "POST",
      headers: { "Content-Type": "text/caddyfile" },
      body: content,
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      const body = await res.text();
      return { reloaded: false, error: `Caddy reload failed (${res.status}): ${body.trim()}` };
    }
    return { reloaded: true };
  } catch (error) {
    return {
      reloaded: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function caddyHasCloudflarePlugin(binaryPath: string): boolean {
  if (!existsSync(binaryPath)) return false;
  const result = Bun.spawnSync([binaryPath, "list-modules"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (result.exitCode !== 0) return false;
  return result.stdout.toString("utf8").includes("dns.providers.cloudflare");
}

export async function ensureCaddyBinary(): Promise<string> {
  if (caddyHasCloudflarePlugin(CADDY_BIN_PATH)) {
    return CADDY_BIN_PATH;
  }

  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const url = `https://caddyserver.com/api/download?os=darwin&arch=${arch}&p=github.com%2Fcaddy-dns%2Fcloudflare`;
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    throw new Error(`Failed to download Caddy with Cloudflare plugin (${res.status}): ${await res.text()}`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength < 5_000_000) {
    throw new Error(`Downloaded Caddy binary looks truncated (${bytes.byteLength} bytes).`);
  }

  mkdirSync(path.dirname(CADDY_BIN_PATH), { recursive: true });
  const tmpPath = `${CADDY_BIN_PATH}.download.${process.pid}`;
  writeFileSync(tmpPath, bytes);
  chmodSync(tmpPath, 0o755);
  renameSync(tmpPath, CADDY_BIN_PATH);

  if (!caddyHasCloudflarePlugin(CADDY_BIN_PATH)) {
    throw new Error(`Downloaded Caddy at ${CADDY_BIN_PATH} is missing dns.providers.cloudflare.`);
  }
  return CADDY_BIN_PATH;
}

export interface EnsureWildcardDnsOptions {
  baseDomain: string;
  machineName: string;
  targetIp: string;
  apiToken: string;
}

export async function ensureCloudflareWildcardDns(
  options: EnsureWildcardDnsOptions,
): Promise<{ action: "unchanged" | "created" | "updated"; recordName: string; targetIp: string }> {
  const { baseDomain, machineName, targetIp, apiToken } = options;
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/json",
  };

  const zonesRes = await fetch(
    `https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(baseDomain)}`,
    { headers },
  );
  const zonesJson = (await zonesRes.json()) as {
    success: boolean;
    result?: { id: string; name: string }[];
    errors?: { message: string }[];
  };
  if (!zonesRes.ok || !zonesJson.success || !zonesJson.result?.length) {
    const detail = zonesJson.errors?.map((e) => e.message).join("; ") || `HTTP ${zonesRes.status}`;
    throw new Error(`Could not find Cloudflare zone "${baseDomain}": ${detail}`);
  }
  const zoneId = zonesJson.result[0]!.id;
  const recordName = `*.${machineName}.${baseDomain}`;

  const listRes = await fetch(
    `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records?type=A&name=${encodeURIComponent(recordName)}`,
    { headers },
  );
  const listJson = (await listRes.json()) as {
    success: boolean;
    result?: { id: string; content: string; proxied: boolean }[];
    errors?: { message: string }[];
  };
  if (!listRes.ok || !listJson.success) {
    const detail = listJson.errors?.map((e) => e.message).join("; ") || `HTTP ${listRes.status}`;
    throw new Error(`Failed to list Cloudflare DNS records for ${recordName}: ${detail}`);
  }

  const existing = listJson.result?.[0];
  const payload = {
    type: "A",
    name: recordName,
    content: targetIp,
    ttl: 1,
    proxied: false,
    comment: "Managed by mac-project-manager",
  };

  if (existing && existing.content === targetIp && existing.proxied === false) {
    return { action: "unchanged", recordName, targetIp };
  }

  const endpoint = existing
    ? `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records/${existing.id}`
    : `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`;
  const method = existing ? "PUT" : "POST";

  const writeRes = await fetch(endpoint, {
    method,
    headers,
    body: JSON.stringify(payload),
  });
  const writeJson = (await writeRes.json()) as {
    success: boolean;
    errors?: { message: string }[];
  };
  if (!writeRes.ok || !writeJson.success) {
    const detail = writeJson.errors?.map((e) => e.message).join("; ") || `HTTP ${writeRes.status}`;
    throw new Error(`Failed to ${existing ? "update" : "create"} DNS record ${recordName}: ${detail}`);
  }

  return { action: existing ? "updated" : "created", recordName, targetIp };
}

/**
 * Picks the next unused 10-port slot in the project port band (6000-9990) so new apps stay clear
 * of agent-t3-worktree's +10000 port blocks.
 */
export function nextAvailablePort(aliases: Pick<AliasEntry, "port">[], minStart = 6000): number {
  const occupiedSlots = new Set(
    aliases
      .map((a) => a.port)
      .filter((port) => Number.isInteger(port) && port >= minStart && port < 10_000)
      .map((port) => Math.floor(port / 10) * 10),
  );
  const highestInBand = Math.max(minStart - 10, ...occupiedSlots);
  const candidate = highestInBand + 10;
  if (candidate < 10_000 && !occupiedSlots.has(candidate)) {
    return candidate;
  }
  for (let port = minStart; port < 10_000; port += 10) {
    if (!occupiedSlots.has(port)) return port;
  }
  throw new Error("No free 10-port slot available in 6000-9990.");
}

export function caddyLocalRootCaPath(): string {
  return path.join(
    homedir(),
    "Library",
    "Application Support",
    "Caddy",
    "pki",
    "authorities",
    "local",
    "root.crt",
  );
}
