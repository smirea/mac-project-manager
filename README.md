# mac-project-manager

Multi-machine macOS dev-server manager, Caddy HTTPS router, CLI (`mpm`), and native SwiftUI menu bar app.

## What it does

- **Zero-sync HTTPS routing via Caddy** on every Mac:
  - `https://<alias>.<machine>.<baseDomain>` (real Let's Encrypt wildcard cert via Cloudflare DNS-01, reachable over Tailscale from any Mac, iPhone, or iPad)
  - `https://<port>.<machine>.<baseDomain>` for any running worktree or ad-hoc dev port with zero config
  - `https://<alias>.localhost` and `https://<port>.localhost` locally (works offline)
  - Graceful `caddy reload` via Caddy's Admin API (no `sudo`, no `/etc/hosts` writes, no dropped HMR sockets)
- **Passive HTTP + SSE daemon (`mpm daemon`)** on each Mac:
  - Discovers projects in `~/code`, nested git/T3 worktrees, and externally started servers on demand
  - Starts, stops, and restarts projects and worktrees cleanly (process-group teardown) and streams live logs over SSE
  - Zero idle CPU or background network polling when unused
- **Unified CLI (`mpm` / `mac-project-manager`)** and **native macOS menu bar app (`MacProjectManager.app`)** managing all configured Macs from one place, with running worktrees nested inside their parent project.

## Setup on a Mac

```sh
bun install
env-manager down
bun src/cli.ts setup --machine <name> --domain <baseDomain> --peer <peerName>=<peerTailscaleIp>
```

Build and launch the menu bar app:

```sh
mpm app --rebuild
```

## Common commands

```sh
mpm status                       # All projects and nested worktrees across machines
mpm status --running             # Only active servers
mpm start <project> [-m <host>] [-w <branch>]
mpm stop <project> [-m <host>] [-w <branch>]
mpm restart <project> [-m <host>] [-w <branch>]
mpm logs <project> -f [-m <host>] [-w <branch>]
mpm open <project> [-m <host>] [-w <branch>]
mpm alias list [--machine all]
mpm alias set <name> <port> [--machine all]
mpm alias rm <name> [--machine all]
mpm alias next-port
mpm machines check
```

Configuration lives in `~/.config/mac-project-manager/{config.json,aliases.json}`. Secrets (`CLOUDFLARE_API_TOKEN`, `MPM_API_TOKEN`) are managed via `env-manager`.
