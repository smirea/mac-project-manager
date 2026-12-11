# mac-project-manager

- Runtime: Bun + TypeScript (`src/`) for the daemon, Caddy integration, discovery, and `mpm` CLI; Swift 6 / SwiftUI (`app/`) for the macOS menu bar app.
- Secrets (`CLOUDFLARE_API_TOKEN`, `MPM_API_TOKEN`) live in `env-manager` (`.env` schema + `.env.local` values). Never store secrets in `~/.config/mac-project-manager/config.json` or LaunchAgent plists.
- Machine configuration and aliases live in `~/.config/mac-project-manager/{config.json,aliases.json}`. Keep machine names and domains out of tracked source files.
- Checks: `bun run lint && bun run typecheck && bun run test`, and `./app/scripts/build-app.sh` when editing `app/`.
