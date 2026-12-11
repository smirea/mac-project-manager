import { timingSafeEqual } from "node:crypto";
import { hostname } from "node:os";
import { checkCaddyHealth, localMachineDomain, reloadCaddy } from "./caddy.ts";
import {
  loadAliases,
  loadConfig,
  requireApiToken,
  saveAliases,
  validateAliasName,
  validatePort,
} from "./config.ts";
import { discoverMachineProjects } from "./discovery.ts";
import { ProcessManager } from "./processManager.ts";
import type { AliasEntry, LogLine, LogsResponse, MachineStateResponse } from "./types.ts";

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorJson(message: string, status = 400): Response {
  return json({ error: message }, status);
}

export async function runDaemon(): Promise<void> {
  const token = requireApiToken();
  const initialConfig = loadConfig();
  const processManager = new ProcessManager();
  const startedAtMs = Date.now();

  const isAuthorized = (req: Request): boolean => {
    const auth = req.headers.get("authorization");
    if (!auth?.startsWith("Bearer ")) return false;
    return tokensEqual(auth.slice("Bearer ".length).trim(), token);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: initialConfig.daemonPort,
    idleTimeout: 255,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/healthz" && req.method === "GET") {
        const cfg = loadConfig();
        return json({ ok: true, machine: cfg.machineName });
      }

      // Caddy on_demand_tls ask endpoint: only allow leaf certs for single-label *.localhost hosts.
      if (url.pathname === "/internal/caddy-ask" && req.method === "GET") {
        const domain = url.searchParams.get("domain")?.toLowerCase() ?? "";
        if (/^(?:_mpm|[a-z0-9-]+)\.localhost$/.test(domain)) {
          return new Response("ok", { status: 200 });
        }
        return new Response("denied", { status: 403 });
      }

      if (!isAuthorized(req)) {
        return errorJson("Unauthorized", 401);
      }

      try {
        const config = loadConfig();
        const domain = localMachineDomain(config);

        if (url.pathname === "/api/state" && req.method === "GET") {
          const aliases = loadAliases();
          const [caddyHealth, discovered] = await Promise.all([
            checkCaddyHealth(),
            Promise.resolve(
              discoverMachineProjects({
                config,
                aliases,
                managed: processManager.getManagedMap(),
                domain,
              }),
            ),
          ]);
          const localMachine = config.machines.find((m) => m.name === config.machineName);
          const payload: MachineStateResponse = {
            machine: {
              name: config.machineName,
              hostname: hostname(),
              domain,
              tailscaleIp: localMachine?.tailscaleIp,
              daemonPort: config.daemonPort,
              caddyRunning: caddyHealth.running,
              caddyError: caddyHealth.error,
              uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
            },
            projects: discovered.projects,
            aliases,
            unattachedPorts: discovered.unattachedPorts,
            timestamp: new Date().toISOString(),
          };
          return json(payload);
        }

        if (url.pathname === "/api/projects/start" && req.method === "POST") {
          const body = (await req.json()) as { path?: string; command?: string };
          if (!body.path) return errorJson("Missing required field: path");
          const result = await processManager.start(body.path, config, body.command);
          return json({ ok: true, ...result });
        }

        if (url.pathname === "/api/projects/stop" && req.method === "POST") {
          const body = (await req.json()) as { path?: string };
          if (!body.path) return errorJson("Missing required field: path");
          const result = await processManager.stop(body.path, config.daemonPort);
          return json({ ok: true, ...result });
        }

        if (url.pathname === "/api/projects/restart" && req.method === "POST") {
          const body = (await req.json()) as { path?: string; command?: string };
          if (!body.path) return errorJson("Missing required field: path");
          const result = await processManager.restart(body.path, config, body.command);
          return json({ ok: true, ...result });
        }

        if (url.pathname === "/api/logs" && req.method === "GET") {
          const targetPath = url.searchParams.get("path");
          if (!targetPath) return errorJson("Missing required query param: path");
          const limit = Math.min(2_000, Math.max(1, Number(url.searchParams.get("lines") ?? 200) || 200));
          const follow = url.searchParams.get("follow") === "1" || url.searchParams.get("follow") === "true";

          if (!follow) {
            const snapshot = processManager.getLogs(targetPath, limit);
            const payload: LogsResponse = {
              path: targetPath,
              ...snapshot,
            };
            return json(payload);
          }

          const encoder = new TextEncoder();
          let unsubscribe: (() => void) | undefined;
          let heartbeat: ReturnType<typeof setInterval> | undefined;

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const sendLine = (line: LogLine) => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
              };
              const initial = processManager.getLogs(targetPath, limit);
              for (const line of initial.lines) sendLine(line);
              unsubscribe = processManager.subscribeLogs(targetPath, sendLine);
              // Keep SSE connection alive across Caddy / proxies only while a viewer is attached.
              heartbeat = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": keepalive\n\n"));
                } catch {
                  cleanup();
                }
              }, 20_000);

              const cleanup = () => {
                if (heartbeat) {
                  clearInterval(heartbeat);
                  heartbeat = undefined;
                }
                if (unsubscribe) {
                  unsubscribe();
                  unsubscribe = undefined;
                }
              };
              req.signal.addEventListener("abort", cleanup, { once: true });
            },
            cancel() {
              if (heartbeat) clearInterval(heartbeat);
              if (unsubscribe) unsubscribe();
            },
          });

          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-store",
              Connection: "keep-alive",
            },
          });
        }

        if (url.pathname === "/api/aliases" && req.method === "GET") {
          return json({ aliases: loadAliases() });
        }

        if (url.pathname === "/api/aliases/rename" && req.method === "POST") {
          const body = (await req.json()) as {
            oldName?: string;
            newName?: string;
            port?: number;
            projectPath?: string;
          };
          if (!body.newName) return errorJson("Missing required field: newName");
          const newName = validateAliasName(body.newName);
          const oldName = body.oldName ? validateAliasName(body.oldName) : undefined;
          const existing = loadAliases();
          const prevEntry = oldName ? existing.find((a) => a.name === oldName) : undefined;
          const port = validatePort(
            body.port !== undefined ? Number(body.port) : (prevEntry?.port ?? NaN),
          );
          const projectPath = body.projectPath ?? prevEntry?.projectPath;
          const filtered = existing.filter((a) => a.name !== newName && a.name !== oldName);
          const next: AliasEntry = {
            name: newName,
            port,
            ...(projectPath ? { projectPath } : {}),
          };
          filtered.push(next);
          saveAliases(filtered);
          const caddyResult = await reloadCaddy(
            config,
            filtered,
            Boolean(process.env.CLOUDFLARE_API_TOKEN),
          );
          return json({ ok: true, alias: next, removed: oldName && oldName !== newName ? oldName : null, caddy: caddyResult });
        }

        const aliasMatch = url.pathname.match(/^\/api\/aliases\/([^/]+)$/);
        if (aliasMatch) {
          const name = validateAliasName(decodeURIComponent(aliasMatch[1]!));

          if (req.method === "PUT") {
            const body = (await req.json()) as { port?: number; projectPath?: string };
            const port = validatePort(Number(body.port));
            const aliases = loadAliases().filter((a) => a.name !== name);
            const next: AliasEntry = {
              name,
              port,
              ...(body.projectPath ? { projectPath: body.projectPath } : {}),
            };
            aliases.push(next);
            saveAliases(aliases);
            const caddyResult = await reloadCaddy(config, aliases, Boolean(process.env.CLOUDFLARE_API_TOKEN));
            return json({ ok: true, alias: next, caddy: caddyResult });
          }

          if (req.method === "DELETE") {
            const existing = loadAliases();
            const remaining = existing.filter((a) => a.name !== name);
            const removed = remaining.length !== existing.length;
            if (removed) {
              saveAliases(remaining);
              const caddyResult = await reloadCaddy(
                config,
                remaining,
                Boolean(process.env.CLOUDFLARE_API_TOKEN),
              );
              return json({ ok: true, removed, caddy: caddyResult });
            }
            return json({ ok: true, removed: false });
          }
        }

        if (url.pathname === "/api/caddy/reload" && req.method === "POST") {
          const result = await reloadCaddy(
            config,
            loadAliases(),
            Boolean(process.env.CLOUDFLARE_API_TOKEN),
          );
          return json(result, result.reloaded ? 200 : 502);
        }

        return errorJson("Not found", 404);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return errorJson(message, 400);
      }
    },
  });

  const shutdown = async () => {
    await processManager.stopAll(initialConfig.daemonPort);
    server.stop(true);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  process.stderr.write(
    `${new Date().toISOString()} mpm-daemon listening on http://127.0.0.1:${server.port} (machine=${initialConfig.machineName})\n`,
  );
}
