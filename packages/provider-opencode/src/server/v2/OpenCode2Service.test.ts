import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { DEFAULT_PROXY_SETTINGS } from "@t3tools/contracts/settings";
import { attachExplicitProxyOverrides } from "@t3tools/shared/proxy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, vi } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { replaceLocalService } from "./OpenCode2Service.ts";

const service = vi.hoisted(() => ({ discover: vi.fn(), stop: vi.fn(), ensure: vi.fn() }));
vi.mock("@opencode/client/effect/service", () => ({ Service: service }));

const runtimeWithBinaryVersion = (stdout: string) =>
  ({
    runOpenCodeCommand: () => Effect.succeed({ stdout, stderr: "", code: 0 }),
  }) as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.layer(NodeServices.layer)("replaceLocalService", (it) => {
  it.effect(
    "hands off a local service with launch-only proxy values and preserves its own settings",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const configFile = path.join(home, "service.json");
        const contents = JSON.stringify({
          env: { HTTPS_PROXY: "http://user:1", NO_PROXY: "internal" },
        });
        yield* fs.writeFileString(configFile, contents);
        const serverUrl = "http://127.0.0.1:49374";
        service.discover.mockReturnValue(Effect.succeed({ url: serverUrl }));
        service.stop.mockReturnValue(Effect.void);
        service.ensure.mockReturnValue(Effect.void);
        const binaryPath = yield* HostProcess.ExecutablePath;
        const environment = attachExplicitProxyOverrides(
          {
            HOME: home,
            OPENCODE_CONFIG_DIR: home,
            NO_PROXY: "",
          },
          ["NO_PROXY"],
        );
        const run = (proxy: typeof DEFAULT_PROXY_SETTINGS) =>
          replaceLocalService({
            binaryPath,
            serverUrl,
            environment,
            reason: "proxy",
            proxy,
          }).pipe(
            Effect.provideService(
              OpenCodeRuntime.OpenCodeRuntime,
              runtimeWithBinaryVersion("opencode v2.5.1"),
            ),
          );
        const proxy = {
          ...DEFAULT_PROXY_SETTINGS,
          enabled: true,
          httpProxy: "http://test:2",
          httpsProxy: "http://test:3",
        };
        yield* run(proxy);
        expect(service.stop).toHaveBeenCalledWith(expect.objectContaining({ pty: "handoff" }));
        expect(service.ensure).toHaveBeenLastCalledWith(
          expect.objectContaining({
            command: [binaryPath, "serve", "--service"],
            env: expect.objectContaining({
              HTTP_PROXY: proxy.httpProxy,
              HTTPS_PROXY: proxy.httpsProxy,
              NO_PROXY: "",
            }),
          }),
        );
        yield* run(DEFAULT_PROXY_SETTINGS);
        expect(service.ensure).toHaveBeenLastCalledWith(
          expect.objectContaining({
            env: expect.objectContaining({ HTTPS_PROXY: "http://user:1", NO_PROXY: "" }),
          }),
        );
        expect(yield* fs.readFileString(configFile)).toBe(contents);
        vi.clearAllMocks();
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "replaces only this install's 2.x service, keeping its configured env",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped();
        const binDirectory = path.join(home, "bin");
        yield* fileSystem.makeDirectory(binDirectory);
        yield* fileSystem.writeFileString(path.join(binDirectory, "opencode"), "");
        yield* fileSystem.chmod(path.join(binDirectory, "opencode"), 0o755);
        const environment = {
          HOME: home,
          PATH: binDirectory,
          OPENCODE_CONFIG_DIR: home,
          ELECTRON_RUN_AS_NODE: "1",
        };
        yield* fileSystem.writeFileString(
          path.join(home, "service.json"),
          JSON.stringify({ env: { PATH: "/nowhere", XDG_STATE_HOME: "/elsewhere" } }),
        );
        const file = path.join(home, ".local", "state", "opencode", "service.json");
        const run = (binary: string, serverUrl = "http://127.0.0.1:49374") =>
          replaceLocalService({
            reason: "update",
            binaryPath: "opencode",
            serverUrl,
            environment,
          }).pipe(
            Effect.provideService(
              OpenCodeRuntime.OpenCodeRuntime,
              runtimeWithBinaryVersion(binary),
            ),
          );
        service.stop.mockReturnValue(Effect.void);
        service.ensure.mockReturnValue(Effect.void);
        const outdated = (options: { readonly version?: string }) =>
          Effect.succeed(
            options.version === undefined ? { url: "http://0.0.0.0:49374" } : undefined,
          );

        service.discover.mockImplementation(outdated);
        yield* run("opencode v1.18.32");
        expect(service.discover).not.toHaveBeenCalled();

        for (const elsewhere of [
          "http://192.168.1.5:49374",
          "http://127.0.0.1:49999",
          "http://[::1]:49374",
          "http://localhost:49374",
        ]) {
          yield* run("opencode v2.2.5", elsewhere);
        }
        expect(service.discover).toHaveBeenCalledWith({ file });
        service.discover.mockReturnValue(Effect.succeed({ url: "http://0.0.0.0" }));
        yield* run("opencode v2.2.5", "https://127.0.0.1");
        expect(service.ensure).not.toHaveBeenCalled();

        service.discover.mockReturnValue(Effect.undefined);
        yield* run("opencode v2.2.5");
        expect(service.ensure).not.toHaveBeenCalled();

        service.discover.mockReturnValue(Effect.succeed({ url: "http://0.0.0.0:49374" }));
        yield* run("opencode v2.2.5");
        expect(service.stop).not.toHaveBeenCalled();

        service.discover.mockImplementation(outdated);
        yield* run("opencode v2.2.5");
        expect(service.stop).toHaveBeenCalledWith({ file, pty: "handoff" });
        expect(service.ensure).toHaveBeenCalledWith({
          file,
          command: [path.join(binDirectory, "opencode"), "serve", "--service"],
          env: { ...environment, PATH: "/nowhere", ELECTRON_RUN_AS_NODE: undefined },
        });
      }),
  );
});
