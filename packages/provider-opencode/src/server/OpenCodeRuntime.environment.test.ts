import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

describe("startOpenCodeServerProcess", () => {
  it.live("gives the managed server a generated password and the configured proxy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
      const windows = yield* HostProcess.isWindows;
      const binaryPath = path.join(tempDir, windows ? "opencode.cmd" : "opencode");
      const scriptPath = path.join(tempDir, "server.cjs");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        scriptPath,
        `
        const { OPENCODE_SERVER_PASSWORD, HTTPS_PROXY } = process.env;
        require("node:fs").writeFileSync(${JSON.stringify(receivedPath)}, JSON.stringify({ OPENCODE_SERVER_PASSWORD, HTTPS_PROXY }));
        console.log("opencode server listening on http://127.0.0.1:4096");
      `,
      );
      yield* fs.writeFileString(
        binaryPath,
        windows
          ? `@echo off\r\n"${yield* HostProcess.ExecutablePath}" "${scriptPath}" %*\r\n`
          : `#!/bin/sh\nexec "${yield* HostProcess.ExecutablePath}" "${scriptPath}" "$@"\n`,
      );
      if (!windows) yield* fs.chmod(binaryPath, 0o755);

      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: {
              PATH: process.env.PATH,
              OPENCODE_SERVER_PASSWORD: "",
              HTTPS_PROXY: "http://proxy:8080",
            },
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect(JSON.parse(yield* fs.readFileString(receivedPath))).toEqual({
        OPENCODE_SERVER_PASSWORD: server.serverPassword,
        HTTPS_PROXY: "http://proxy:8080",
      });
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
