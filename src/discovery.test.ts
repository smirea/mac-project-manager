import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyAliasRename } from "./config.ts";
import {
  buildUrls,
  hasHttpClientProject,
  parseEnvText,
  parseLsofListenOutput,
  pickPrimaryPort,
  resolveTargetUrls,
} from "./discovery.ts";

describe("env and listener parsing", () => {
  test("parseEnvText handles quotes and env-manager inline type comments", () => {
    const parsed = parseEnvText(`
# env-manager: sample
UI_PORT=14240 # {int:min(1),max(65535)}
API_PORT=14241 # {int}
VITE_HOST='vitals.localhost' # {string}
EMPTY= # {optional string}
`);
    expect(parsed.UI_PORT).toBe("14240");
    expect(parsed.API_PORT).toBe("14241");
    expect(parsed.VITE_HOST).toBe("vitals.localhost");
    expect(parsed.EMPTY).toBeUndefined();
  });

  test("parseLsofListenOutput deduplicates IPv4 and IPv6 sockets for the same pid+port", () => {
    const output = [
      "p1234",
      "cbun",
      "n127.0.0.1:14240",
      "n[::1]:14240",
      "n127.0.0.1:14241",
    ].join("\n");
    expect(parseLsofListenOutput(output)).toEqual([
      { pid: 1234, command: "bun", port: 14_240 },
      { pid: 1234, command: "bun", port: 14_241 },
    ]);
  });

  test("pickPrimaryPort prefers configured UI port over listening API port", () => {
    expect(
      pickPrimaryPort({
        listeningPorts: [14_240, 14_241],
        configuredPort: 14_240,
        aliasPorts: [14_240],
      }),
    ).toBe(14_240);
    expect(
      pickPrimaryPort({
        listeningPorts: [24_241, 24_240],
        configuredPort: 24_240,
        aliasPorts: [],
      }),
    ).toBe(24_240);
    expect(
      pickPrimaryPort({
        listeningPorts: [9229, 14_241],
        configuredPort: 14_240,
        aliasPorts: [14_240],
        knownPorts: [14_240, 14_241],
      }),
    ).toBe(14_241);
  });

  test("resolveTargetUrls uses the listening port URL instead of an alias bound to a non-listening port", () => {
    expect(
      resolveTargetUrls({
        listeningPorts: [14_241],
        configuredPort: 14_240,
        knownPorts: [14_240, 14_241],
        explicitAliases: [{ name: "pandemic-s0", port: 14_240 }],
        domain: "mbp.stf.lol",
      }),
    ).toEqual({
      primaryPort: 14_241,
      aliases: ["pandemic-s0"],
      urls: ["https://14241.mbp.stf.lol", "https://14241.localhost"],
      primaryUrl: "https://14241.mbp.stf.lol",
    });

    expect(
      resolveTargetUrls({
        listeningPorts: [14_240, 14_241],
        configuredPort: 14_240,
        knownPorts: [14_240, 14_241],
        explicitAliases: [{ name: "pandemic-s0", port: 14_240 }],
        domain: "mbp.stf.lol",
      }),
    ).toEqual({
      primaryPort: 14_240,
      aliases: ["pandemic-s0"],
      urls: ["https://pandemic-s0.mbp.stf.lol", "https://pandemic-s0.localhost"],
      primaryUrl: "https://pandemic-s0.mbp.stf.lol",
    });

    expect(
      resolveTargetUrls({
        listeningPorts: [],
        configuredPort: 14_240,
        knownPorts: [14_240, 14_241],
        explicitAliases: [{ name: "pandemic-s0", port: 14_240 }],
        domain: "mbp.stf.lol",
      }),
    ).toEqual({
      primaryPort: 14_240,
      aliases: ["pandemic-s0"],
      urls: ["https://pandemic-s0.mbp.stf.lol", "https://pandemic-s0.localhost"],
      primaryUrl: "https://pandemic-s0.mbp.stf.lol",
    });
  });

  test("buildUrls returns domain + localhost URLs for aliases and port fallback for worktrees", () => {
    expect(
      buildUrls({
        aliases: ["pandemic0"],
        primaryPort: 14_240,
        domain: "devbox.stf.lol",
      }),
    ).toEqual({
      urls: ["https://pandemic0.devbox.stf.lol", "https://pandemic0.localhost"],
      primaryUrl: "https://pandemic0.devbox.stf.lol",
    });

    expect(
      buildUrls({
        aliases: [],
        primaryPort: 24_240,
        domain: "devbox.stf.lol",
      }),
    ).toEqual({
      urls: ["https://24240.devbox.stf.lol", "https://24240.localhost"],
      primaryUrl: "https://24240.devbox.stf.lol",
    });
  });

  test("hasHttpClientProject filters out CLI tools and Chrome extensions while keeping web apps", () => {
    const base = mkdtempSync(path.join(tmpdir(), "mpm-http-test-"));
    try {
      const cliDir = path.join(base, "env-manager");
      mkdirSync(cliDir);
      writeFileSync(
        path.join(cliDir, "package.json"),
        JSON.stringify({ scripts: { dev: "bun --watch src/cli.ts" }, dependencies: { yargs: "18" } }),
      );
      expect(hasHttpClientProject(cliDir, { allPorts: [] })).toBe(false);

      const extDir = path.join(base, "ext");
      mkdirSync(extDir);
      writeFileSync(
        path.join(extDir, "package.json"),
        JSON.stringify({ scripts: { dev: "wxt" }, devDependencies: { wxt: "0.20", vite: "8" } }),
      );
      expect(hasHttpClientProject(extDir, { allPorts: [] })).toBe(false);

      const webDir = path.join(base, "web-app");
      mkdirSync(path.join(webDir, "apps", "web"), { recursive: true });
      writeFileSync(
        path.join(webDir, "apps", "web", "package.json"),
        JSON.stringify({ devDependencies: { vite: "8.0.0" } }),
      );
      expect(hasHttpClientProject(webDir, { allPorts: [] })).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("renaming a project alias replaces prior aliases for that project without clobbering unrelated aliases on the same port", () => {
    const initial = [
      {
        name: "pandemic-s0",
        port: 14_240,
        projectPath: "/Users/stefan/code/boardgame-pandemic-legacy-season-0",
      },
      { name: "boardgame-pandemic-legacy-season-0", port: 14_240 },
      { name: "the-final-health-app", port: 6000 },
      { name: "vitals", port: 6000 },
    ];

    const renamed = applyAliasRename(initial, {
      oldName: "pandemic-s0",
      newName: "pl0",
      port: 14_240,
      projectName: "boardgame-pandemic-legacy-season-0",
    });

    expect(renamed.entry).toEqual({
      name: "pl0",
      port: 14_240,
      projectName: "boardgame-pandemic-legacy-season-0",
      projectPath: "/Users/stefan/code/boardgame-pandemic-legacy-season-0",
    });
    expect(renamed.aliases.filter((a) => a.port === 14_240)).toEqual([renamed.entry]);

    const vitalsRenamed = applyAliasRename(renamed.aliases, {
      oldName: "vitals",
      newName: "my-vitals",
      port: 6000,
      projectName: "vitals",
    });

    expect(vitalsRenamed.aliases.find((a) => a.name === "the-final-health-app")).toEqual({
      name: "the-final-health-app",
      port: 6000,
    });
    expect(vitalsRenamed.aliases.find((a) => a.name === "my-vitals")).toEqual({
      name: "my-vitals",
      port: 6000,
      projectName: "vitals",
    });
  });
});
