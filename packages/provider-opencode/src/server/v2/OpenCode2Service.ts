import { Service } from "@opencode/client/effect/service";
import type { ProxySettings } from "@t3tools/contracts/settings";
import {
  applyGlobalProxyEnv,
  explicitProxyEnvironment,
  stripOppositeCaseProxyVarsForOverrides,
} from "@t3tools/shared/proxy";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { probeOpenCodeBinary } from "../versionProbe.ts";

const decodeServiceConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ env: Schema.optional(Schema.Record(Schema.String, Schema.String)) }),
  ),
);

function isRegisteredService(registeredUrl: string, serverUrl: string): boolean {
  const registered = URL.parse(registeredUrl);
  const configured = URL.parse(serverUrl);
  if (
    registered === null ||
    configured === null ||
    registered.protocol !== configured.protocol ||
    registered.pathname !== configured.pathname ||
    registered.port !== configured.port
  ) {
    return false;
  }
  // A wildcard listener covers only its own address family's loopback; `localhost` could be either.
  return (
    registered.hostname === configured.hostname ||
    (registered.hostname === "0.0.0.0" && configured.hostname === "127.0.0.1") ||
    (registered.hostname === "[::]" && configured.hostname === "[::1]")
  );
}

/**
 * Replaces the way the TUI's restart does, which hands persistent terminals to the new process.
 * `opencode service restart` shuts them down instead.
 */
export const replaceLocalService = Effect.fn("OpenCode2Service.replaceLocalService")(
  function* (input: {
    readonly binaryPath: string;
    readonly serverUrl: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly proxy?: ProxySettings | undefined;
    readonly reason: "update" | "proxy";
  }) {
    const { generation, version } = yield* probeOpenCodeBinary(input.binaryPath, input.environment);
    if (generation !== "v2") return;

    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const home = input.environment.HOME ?? (yield* HostProcess.HomeDirectory);
    const file = path.join(
      input.environment.XDG_STATE_HOME ?? path.join(home, ".local", "state"),
      "opencode",
      "service.json",
    );
    // `Service.incumbent` would send the local service's password to the configured URL, which may
    // be another machine. `discover` only contacts the address in the local registration.
    const service = yield* Service.discover({ file });
    if (service === undefined || !isRegisteredService(service.url, input.serverUrl)) return;

    // Configured variables below can change PATH, which a bare name would then resolve against.
    const executable = yield* resolveCommandPath(input.binaryPath, { env: input.environment });
    if (executable === null)
      return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "service",
        detail: "OpenCode executable not found.",
      });
    // A scope of its own keeps the service alive when T3 Code's systemd unit stops.
    const launch = yield* (yield* AgentScope).wrap({
      command: executable,
      args: ["serve", "--service"],
      name: "opencode-service",
      env: input.environment,
      shared: true,
      survivesRestart: true,
    });
    const command = yield* resolveSpawnCommand(launch.command, launch.args, {
      env: input.environment,
      extendEnv: true,
      bypassNpmShim: true,
    });
    // The service spawns without a shell; stopping it first would leave nothing running.
    if (command.shell) {
      return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "service",
        detail: "OpenCode service cannot be replaced through a shell shim.",
      });
    }

    const config = yield* fileSystem
      .readFileString(
        path.join(
          input.environment.OPENCODE_CONFIG_DIR ??
            path.join(input.environment.XDG_CONFIG_HOME ?? path.join(home, ".config"), "opencode"),
          "service.json",
        ),
      )
      .pipe(
        Effect.flatMap(decodeServiceConfig),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      );
    const { XDG_STATE_HOME: _state, ...configured } = config?.env ?? {};
    const platform = yield* HostProcess.Platform;
    const overrides = explicitProxyEnvironment(input.environment);
    const explicitOverrideNames = Object.keys(overrides);
    const base = { ...input.environment, ...configured };
    for (const name of Object.keys(base)) {
      if (platform === "win32" && explicitOverrideNames.includes(name.toUpperCase()))
        delete base[name];
    }
    // Overlay only at launch. The user's service.json remains the source of truth on disable.
    const env = applyGlobalProxyEnv(
      stripOppositeCaseProxyVarsForOverrides(
        { ...base, ...overrides },
        explicitOverrideNames,
        platform,
      ),
      input.proxy,
      { platform, command: input.binaryPath, args: ["serve", "--service"], explicitOverrideNames },
    );

    if (input.reason === "update" && (yield* Service.discover({ file, version })) !== undefined)
      return;

    // `ensure` with a version would kill every new service whose version never matches the probe,
    // and being interrupted between the stop and the start would leave no service running.
    yield* Service.stop({ file, pty: "handoff" }).pipe(
      Effect.andThen(
        Service.ensure({
          file,
          command: [command.command, ...command.args],
          // T3 Desktop's backend sets this; undefined overrides the inherited value at spawn.
          env: { ...env, ELECTRON_RUN_AS_NODE: undefined } as unknown as Record<string, string>,
        }),
      ),
      Effect.uninterruptible,
    );
  },
);
