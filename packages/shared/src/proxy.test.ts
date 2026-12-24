import { DEFAULT_PROXY_SETTINGS, type ProxySettings } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  applyGlobalProxyEnv,
  buildChromiumProxyConfig,
  effectiveServerNoProxy,
  matchesProxyCommandFilter,
  normalizeCommandForProxyFilter,
  stripOppositeCaseProxyVarsForOverrides,
} from "./proxy.ts";

const activeProxy = (overrides: Partial<ProxySettings> = {}): ProxySettings => ({
  ...DEFAULT_PROXY_SETTINGS,
  enabled: true,
  httpProxy: "http://127.0.0.1:10808",
  httpsProxy: "http://127.0.0.1:10808",
  noProxy: "localhost,127.0.0.1,::1",
  commandFilter: [],
  ...overrides,
});

describe("effectiveServerNoProxy", () => {
  it("always keeps loopback entries even when user clears noProxy", () => {
    expect(effectiveServerNoProxy("")).toBe("localhost,127.0.0.1,::1");
    expect(effectiveServerNoProxy("corp.local, 10.0.0.0/8")).toBe(
      "localhost,127.0.0.1,::1,corp.local,10.0.0.0/8",
    );
    expect(effectiveServerNoProxy("LOCALHOST,127.0.0.1,internal.test")).toBe(
      "localhost,127.0.0.1,::1,internal.test",
    );
  });
});

describe("buildChromiumProxyConfig", () => {
  it("returns system mode when disabled or blank", () => {
    expect(buildChromiumProxyConfig(DEFAULT_PROXY_SETTINGS)).toEqual({ mode: "system" });
    expect(
      buildChromiumProxyConfig({
        ...DEFAULT_PROXY_SETTINGS,
        enabled: true,
        httpProxy: "",
        httpsProxy: "",
      }),
    ).toEqual({ mode: "system" });
  });

  it("formats fixed_servers rules and brackets IPv6 loopback in bypass rules", () => {
    expect(
      buildChromiumProxyConfig(
        activeProxy({
          httpProxy: "http://127.0.0.1:8080",
          httpsProxy: "http://127.0.0.1:8443",
          noProxy: "corp.local",
        }),
      ),
    ).toEqual({
      mode: "fixed_servers",
      proxyRules: "http=http://127.0.0.1:8080;https=http://127.0.0.1:8443",
      proxyBypassRules: "localhost,127.0.0.1,[::1],corp.local",
    });
  });
});

describe("normalizeCommandForProxyFilter & matchesProxyCommandFilter", () => {
  it("strips binary paths, Windows extensions, and leading git global flags", () => {
    expect(
      normalizeCommandForProxyFilter(
        "C:\\Program Files\\Git\\cmd\\git.exe",
        ["-c", "core.fsmonitor=false", "-C", "F:\\repo", "commit", "-m", "hi"],
        "win32",
      ),
    ).toBe("git commit -m hi");

    expect(
      normalizeCommandForProxyFilter(
        "/usr/bin/git",
        ["--git-dir=/tmp/repo/.git", "--no-optional-locks", "push", "origin", "main"],
        "linux",
      ),
    ).toBe("git push origin main");
  });

  it("matches bare binary names, trailing globs, and Windows case-insensitively", () => {
    const patterns = ["git commit *", "gh", "curl*--noproxy*"];

    expect(matchesProxyCommandFilter(patterns, "gh", ["pr", "list"], "darwin")).toBe(true);
    expect(matchesProxyCommandFilter(patterns, "/opt/homebrew/bin/gh", [], "darwin")).toBe(true);
    expect(matchesProxyCommandFilter(patterns, "ghq", ["list"], "darwin")).toBe(false);

    expect(
      matchesProxyCommandFilter(
        patterns,
        "git",
        ["-c", "core.fsmonitor=false", "commit", "-m", "msg"],
        "linux",
      ),
    ).toBe(true);
    expect(matchesProxyCommandFilter(patterns, "git", ["commit"], "linux")).toBe(true);
    expect(matchesProxyCommandFilter(patterns, "git", ["push", "origin"], "linux")).toBe(false);

    expect(
      matchesProxyCommandFilter(["GIT COMMIT *"], "C:\\Git\\git.exe", ["commit", "-a"], "win32"),
    ).toBe(true);
  });
});

describe("applyGlobalProxyEnv", () => {
  it("injects upper and lower case on POSIX and overrides host env", () => {
    const env = applyGlobalProxyEnv(
      { HTTP_PROXY: "http://stale:9999", https_proxy: "http://stale:9999", PATH: "/usr/bin" },
      activeProxy(),
      { platform: "linux", command: "git", args: ["fetch"] },
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:10808",
      http_proxy: "http://127.0.0.1:10808",
      HTTPS_PROXY: "http://127.0.0.1:10808",
      https_proxy: "http://127.0.0.1:10808",
      NO_PROXY: "localhost,127.0.0.1,::1",
      no_proxy: "localhost,127.0.0.1,::1",
    });
  });

  it("deduplicates case-insensitively to uppercase on Windows", () => {
    const env = applyGlobalProxyEnv(
      { http_proxy: "http://old:1", Https_Proxy: "http://old:2" },
      activeProxy(),
      { platform: "win32", command: "codex", args: [] },
    );
    expect(env).toEqual({
      HTTP_PROXY: "http://127.0.0.1:10808",
      HTTPS_PROXY: "http://127.0.0.1:10808",
      NO_PROXY: "localhost,127.0.0.1,::1",
    });
  });

  it("skips injection and leaves host env intact when command matches filter", () => {
    const hostEnv = { HTTP_PROXY: "http://host-proxy:3128" };
    const env = applyGlobalProxyEnv(
      hostEnv,
      activeProxy({ commandFilter: ["git commit *", "gh"] }),
      {
        platform: "linux",
        command: "git",
        args: ["-c", "core.fsmonitor=false", "commit", "-m", "test"],
      },
    );
    expect(env).toBe(hostEnv);
  });

  it("respects explicit per-provider override groups including empty-string opt-out", () => {
    const env = applyGlobalProxyEnv({ PATH: "/usr/bin" }, activeProxy(), {
      platform: "darwin",
      explicitOverrideNames: ["https_proxy"],
    });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:10808");
    expect(env.http_proxy).toBe("http://127.0.0.1:10808");
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.https_proxy).toBeUndefined();
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");

    const cleaned = stripOppositeCaseProxyVarsForOverrides(
      { HTTPS_PROXY: "", https_proxy: "http://host:1" },
      ["HTTPS_PROXY"],
      "darwin",
    );
    expect(cleaned).toEqual({ HTTPS_PROXY: "" });
  });
});
