// oxlint-disable effecttsgo/node-builtin-import -- Tests a real local HTTP proxy server against undici and FetchHttpClient.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import { it } from "@effect/vitest";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import {
  DEFAULT_PROXY_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  type ProxySettings,
} from "@t3tools/contracts/settings";
import { agentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { attachExplicitProxyOverrides } from "@t3tools/shared/proxy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect } from "vite-plus/test";

import { configureOutboundProxyDispatcher, makeHttp1Dispatcher } from "../outboundHttp.ts";
import * as ServerSettings from "../serverSettings.ts";
import { redactServerSettingsForClient } from "../serverSettings.ts";
import * as GlobalProxy from "./GlobalProxy.ts";
import * as ProxyCheck from "./ProxyCheck.ts";

const defaultDispatcher = Undici.getGlobalDispatcher();

describe("GlobalProxy & ProxyCheck", () => {
  let proxyServer: NodeHttp.Server;
  let proxyOrigin = "";
  let proxyMode: "ok" | "auth-required" = "ok";
  let seenProxyTargets: Array<string> = [];

  beforeAll(async () => {
    proxyServer = NodeHttp.createServer((req, res) => {
      seenProxyTargets.push(req.url ?? "");
      if (proxyMode === "auth-required") {
        res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("proxied-ok");
    });
    proxyServer.on("connect", (req, clientSocket) => {
      seenProxyTargets.push(`CONNECT ${req.url ?? ""}`);
      if (proxyMode === "auth-required") {
        clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        clientSocket.end();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSocket.end();
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const addr = proxyServer.address() as NodeNet.AddressInfo;
    proxyOrigin = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(() => {
    proxyMode = "ok";
    seenProxyTargets = [];
    Undici.setGlobalDispatcher(defaultDispatcher);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  });

  it.effect("routes non-loopback fetch through configured proxy and always bypasses loopback", () =>
    Effect.gen(function* () {
      const loopbackTarget = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("direct-loopback");
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => loopbackTarget.listen(0, "127.0.0.1", resolve)),
      );
      const loopbackPort = (loopbackTarget.address() as NodeNet.AddressInfo).port;
      yield* Effect.ensuring(
        Effect.gen(function* () {
          configureOutboundProxyDispatcher({
            ...DEFAULT_PROXY_SETTINGS,
            enabled: true,
            httpProxy: proxyOrigin,
            httpsProxy: "",
            // Even if the user empties noProxy, T3 must keep loopback bypassed.
            noProxy: "",
          });

          const directText = yield* HttpClient.get(`http://127.0.0.1:${loopbackPort}/health`).pipe(
            Effect.flatMap((response) => response.text),
          );
          expect(directText).toBe("direct-loopback");
          expect(seenProxyTargets).toEqual([]);

          const proxiedText = yield* HttpClient.get("http://example.invalid/ping").pipe(
            Effect.flatMap((response) => response.text),
          );
          expect(proxiedText).toBe("proxied-ok");
          expect(seenProxyTargets).toContain("http://example.invalid/ping");

          yield* Effect.promise(async () => {
            const dispatcher = makeHttp1Dispatcher(
              Undici,
              {
                connect: (_options, connected) => {
                  const socket = NodeNet.connect(loopbackPort, "127.0.0.1", () =>
                    connected(null, socket),
                  );
                },
              },
              { httpProxy: proxyOrigin, noProxy: "10.110.0.0/16,fd12:3456::/32" },
            );
            const read = async (host: string) =>
              (await Undici.request(`http://${host}/health`, { dispatcher })).body.text();
            try {
              expect(await read("10.110.1.2")).toBe("direct-loopback");
              expect(await read("[fd12:3456::1]")).toBe("direct-loopback");
              expect(await read("10.111.0.1")).toBe("proxied-ok");
            } finally {
              await dispatcher.close();
            }
          });
        }),
        Effect.promise(() => new Promise<void>((resolve) => loopbackTarget.close(() => resolve()))),
      );
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  it.effect("ProxyCheck reports Connected, AuthRequired, and InvalidUrl", () =>
    Effect.gen(function* () {
      const proxyCheck = yield* ProxyCheck.ProxyCheck;

      const invalid = yield* proxyCheck.check({ httpProxy: "socks5://127.0.0.1:1080" });
      expect(invalid).toEqual({ _tag: "InvalidUrl" });

      const connected = yield* proxyCheck.check({ httpProxy: proxyOrigin });
      expect(connected._tag).toBe("Connected");

      proxyMode = "auth-required";
      const authRequired = yield* proxyCheck.check({ httpProxy: proxyOrigin });
      expect(authRequired).toEqual({ _tag: "AuthRequired" });
    }).pipe(Effect.provide(ProxyCheck.layer.pipe(Layer.provide(ServerSettings.layerTest())))),
  );

  it.effect(
    "layerProxySpawner injects live proxy, respects commandFilter, and keeps explicit overrides",
    () =>
      Effect.gen(function* () {
        const captured: Array<ChildProcess.StandardCommand> = [];
        const proxyRef = yield* Ref.make<ProxySettings>({
          ...DEFAULT_PROXY_SETTINGS,
          enabled: true,
          httpProxy: "http://127.0.0.1:10808",
          httpsProxy: "http://127.0.0.1:10808",
          noProxy: "localhost,127.0.0.1,::1",
          commandFilter: ["git commit *", "gh"],
        });

        const fakeInner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") captured.push(command);
            return Effect.succeed({} as ChildProcessSpawner.ChildProcessHandle);
          }),
        );

        const spawnerLayer = GlobalProxy.layerProxySpawner.pipe(
          Layer.provide(fakeInner),
          Layer.provide(Layer.succeed(GlobalProxy.LiveGlobalProxyRef, proxyRef)),
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
          Layer.provide(
            Layer.succeed(HostProcess.Environment, {
              PATH: "/usr/bin",
              HTTP_PROXY: "http://stale:1",
            }),
          ),
        );

        yield* Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

          // 1. Unfiltered command gets global proxy (overriding stale host env)
          yield* spawner.spawn(ChildProcess.make("git", ["fetch", "origin"]));
          expect(captured.at(-1)?.options.env?.HTTP_PROXY).toBe("http://127.0.0.1:10808");
          expect(captured.at(-1)?.options.env?.http_proxy).toBe("http://127.0.0.1:10808");
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:10808");

          // 2. Filtered git command (with T3 leading -c flag) skips global proxy
          yield* spawner.spawn(
            ChildProcess.make("git", ["-c", "core.fsmonitor=false", "commit", "-m", "hi"]),
          );
          expect(captured.at(-1)?.options.env).toBeUndefined();

          // 3. Filtered bare binary skips global proxy
          yield* spawner.spawn(ChildProcess.make("gh", ["pr", "list"]));
          expect(captured.at(-1)?.options.env).toBeUndefined();

          // 4. Explicit per-provider empty string opts out of HTTPS_PROXY while keeping HTTP_PROXY
          yield* spawner.spawn(
            ChildProcess.make("codex", ["--version"], {
              env: { PATH: "/usr/bin", HTTP_PROXY: "http://stale:1", HTTPS_PROXY: "" },
              extendEnv: false,
            }),
          );
          expect(captured.at(-1)?.options.env?.HTTP_PROXY).toBe("http://127.0.0.1:10808");
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("");
          expect(captured.at(-1)?.options.env?.https_proxy).toBeUndefined();

          yield* spawner.spawn(ChildProcess.make("agent", [], { env: { HOME: "/isolated" } }));
          expect(captured.at(-1)?.options.env?.PATH).toBeUndefined();
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:10808");

          // A provider launch that passes a full env snapshot still gets the live HTTPS_PROXY.
          yield* spawner.spawn(
            ChildProcess.make("claude", ["--version"], {
              env: { PATH: "/usr/bin", HTTP_PROXY: "http://stale:1" },
              extendEnv: false,
            }),
          );
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:10808");
          expect(captured.at(-1)?.options.env?.HTTP_PROXY).toBe("http://127.0.0.1:10808");

          // An instance's explicit proxy override still wins over the global proxy.
          yield* spawner.spawn(
            ChildProcess.make("agent", ["--version"], {
              env: attachExplicitProxyOverrides(
                {
                  PATH: "/usr/bin",
                  HTTP_PROXY: "http://stale:1",
                  HTTPS_PROXY: "http://instance-proxy:3128",
                },
                ["HTTPS_PROXY"],
              ),
              extendEnv: false,
            }),
          );
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("http://instance-proxy:3128");
          expect(captured.at(-1)?.options.env?.https_proxy).toBeUndefined();
          expect(captured.at(-1)?.options.env?.HTTP_PROXY).toBe("http://127.0.0.1:10808");

          // Linux scope wrapper: proxy env and commandFilter both apply to the real command.
          yield* spawner.spawn(
            ChildProcess.make("systemd-run", [
              "--scope",
              "--unit=t3-agent",
              "--",
              "git",
              "fetch",
              "origin",
            ]),
          );
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:10808");
          yield* spawner.spawn(
            ChildProcess.make("systemd-run", [
              "--scope",
              "--unit=t3-agent",
              "--",
              "git",
              "commit",
              "-m",
              "hi",
            ]),
          );
          expect(captured.at(-1)?.options.env).toBeUndefined();

          for (const scope of [
            undefined,
            {
              runtimeDir: "/run/user/1000",
              systemdRun: "/usr/bin/systemd-run",
              slice: "agents.slice",
              unit: "test.scope",
              options: [],
            },
          ]) {
            const wrapped = agentScopeCommand({
              command: "/usr/bin/gh",
              args: ["pr", "list"],
              scope,
            });
            yield* spawner.spawn(ChildProcess.make(wrapped.command, wrapped.args));
            expect(captured.at(-1)?.options.env).toBeUndefined();
          }
          yield* spawner.spawn(
            ChildProcess.make("/bin/sh", [
              "-c",
              "exec",
              "t3-acp-cgroup-wrapper",
              "/lease",
              "group",
              "/usr/bin/gh",
              "pr",
            ]),
          );
          expect(captured.at(-1)?.options.env).toBeUndefined();

          // POSIX Claude wrapper: `sh -c <script> t3-claude <cwd> <command> <args>` unwraps the same way.
          yield* spawner.spawn(
            ChildProcess.make("/bin/sh", [
              "-c",
              'exec "$@"',
              "t3-claude",
              "/work",
              "claude",
              "--version",
            ]),
          );
          expect(captured.at(-1)?.options.env?.HTTPS_PROXY).toBe("http://127.0.0.1:10808");
          yield* spawner.spawn(
            ChildProcess.make("/bin/sh", [
              "-c",
              'exec "$@"',
              "t3-claude",
              "/work",
              "gh",
              "pr",
              "list",
            ]),
          );
          expect(captured.at(-1)?.options.env).toBeUndefined();

          yield* Ref.set(proxyRef, DEFAULT_PROXY_SETTINGS);
          yield* spawner.spawn(ChildProcess.make("agent", [], { env: { HOME: "/isolated" } }));
          expect(captured.at(-1)?.options.env).toEqual({ HOME: "/isolated" });
        }).pipe(Effect.provide(spawnerLayer), Effect.scoped);
      }),
  );

  it("redacts credentials in proxy URLs for clients and requires providers:manage scope", () => {
    const redacted = redactServerSettingsForClient(
      {
        ...DEFAULT_SERVER_SETTINGS,
        proxy: {
          ...DEFAULT_PROXY_SETTINGS,
          enabled: true,
          httpProxy: "http://alice:s3cret@proxy.corp:8080",
          httpsProxy: "https://bob:topsecret@proxy.corp:8443",
        },
      },
      { secretReferences: true, httpUsageLimitSources: true },
    );
    expect(redacted.proxy.httpProxy).not.toContain("s3cret");
    expect(redacted.proxy.httpsProxy).not.toContain("topsecret");
    expect(requiredScopesForServerSettingsPatch({ proxy: { enabled: true } })).toEqual([
      AuthProvidersManageScope,
    ]);
  });
});
