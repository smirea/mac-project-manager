import { describe, expect, test } from "bun:test";
import {
  buildUrls,
  parseEnvText,
  parseLsofListenOutput,
  pickPrimaryPort,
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
});
