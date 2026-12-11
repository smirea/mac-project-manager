import { describe, expect, test } from "bun:test";
import { nextAvailablePort, renderCaddyfile, subdomainLabelIndex } from "./caddy.ts";
import { validateAliasName, validatePort } from "./config.ts";

describe("caddyfile generation", () => {
  test("computes right-to-left label index for multi-level domains", () => {
    expect(subdomainLabelIndex("devbox.stf.lol")).toBe(3);
    expect(subdomainLabelIndex("devbox.example.co.uk")).toBe(4);
  });

  test("renders single wildcard TLS block with _mpm route and blocks admin/daemon ports", () => {
    const caddyfile = renderCaddyfile({
      domain: "devbox.stf.lol",
      daemonPort: 42_990,
      aliases: [
        { name: "vitals", port: 6000 },
        { name: "pandemic0", port: 14_240 },
      ],
      useCloudflareTls: true,
    });

    expect(caddyfile).toContain("*.devbox.stf.lol {");
    expect(caddyfile).toContain("@mpm host _mpm.devbox.stf.lol");
    expect(caddyfile).toContain("import mpm_routes {labels.3}");
    expect(caddyfile).toContain('2019 ""');
    expect(caddyfile).toContain('42990 ""');
    expect(caddyfile).toContain("pandemic0 127.0.0.1:14240");
    expect(caddyfile).toContain("vitals 127.0.0.1:6000");
    expect(caddyfile).toContain("on_demand_tls {");
    expect(caddyfile).toContain("https:// {");
    expect(caddyfile).toContain("import mpm_routes {labels.1}");
  });

  test("omits public domain block when Cloudflare TLS is disabled", () => {
    const caddyfile = renderCaddyfile({
      domain: "devbox.stf.lol",
      daemonPort: 42_990,
      aliases: [],
      useCloudflareTls: false,
    });

    expect(caddyfile).not.toContain("*.devbox.stf.lol");
    expect(caddyfile).toContain("https:// {");
  });

  test("renders tailscale TLS passthrough for extra .ts.net hosts", () => {
    const caddyfile = renderCaddyfile({
      domain: "mbp.stf.lol",
      daemonPort: 42_990,
      aliases: [],
      useCloudflareTls: true,
      extraHosts: { "my-mac.tailnet.ts.net": "127.0.0.1:3773" },
    });

    expect(caddyfile).toContain("my-mac.tailnet.ts.net {");
    expect(caddyfile).toContain("get_certificate tailscale");
    expect(caddyfile).toContain("reverse_proxy 127.0.0.1:3773");
  });
});

describe("alias and port allocation rules", () => {
  test("nextAvailablePort stays in the 6000-9990 project band despite high ports", () => {
    expect(nextAvailablePort([])).toBe(6000);
    expect(
      nextAvailablePort([
        { port: 6000 },
        { port: 6001 },
        { port: 6190 },
        { port: 14_240 },
      ]),
    ).toBe(6200);
  });

  test("validateAliasName normalizes valid labels and rejects reserved names", () => {
    expect(validateAliasName("https://Pandemic0.localhost")).toBe("pandemic0");
    expect(() => validateAliasName("_mpm")).toThrow();
    expect(() => validateAliasName("14240")).toThrow();
    expect(() => validateAliasName("bad.sub")).toThrow();
  });

  test("validatePort rejects out-of-range and non-integer ports", () => {
    expect(validatePort(6000)).toBe(6000);
    expect(() => validatePort(0)).toThrow();
    expect(() => validatePort(70_000)).toThrow();
    expect(() => validatePort(6000.5)).toThrow();
  });
});
