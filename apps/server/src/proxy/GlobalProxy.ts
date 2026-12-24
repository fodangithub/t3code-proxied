import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROXY_SETTINGS, type ProxySettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  applyGlobalProxyEnv,
  detectExplicitProxyOverrideNames,
  hasActiveGlobalProxy,
  LiveProxySettingsRef as LiveGlobalProxyRef,
  stripOppositeCaseProxyVarsForOverrides,
} from "@t3tools/shared/proxy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { configureOutboundProxyDispatcher } from "../outboundHttp.ts";
import * as ServerSettings from "../serverSettings.ts";

export class GlobalProxy extends Context.Service<
  GlobalProxy,
  {
    readonly get: Effect.Effect<ProxySettings>;
  }
>()("t3/proxy/GlobalProxy") {}

/** Provider packages read this same reference, so it lives in shared instead of the server. */
export { LiveGlobalProxyRef };

const unwrapArg = (arg: string | Redacted.Redacted<string>): string =>
  Redacted.isRedacted(arg) ? Redacted.value(arg) : arg;

function unwrapEffectiveCommand(
  command: string,
  args: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  // AgentScope can nest systemd-run inside its shell trampoline. Match the provider command.
  while (args.length > 0) {
    const base = command.split(/[\\/]+/u).at(-1);
    let index: number;
    if (base === "systemd-run") {
      const separator = args.indexOf("--");
      if (separator < 0) break;
      index = separator + 1;
    } else if (base === "sh" && args[0] === "-c") {
      switch (args[2]) {
        case "t3-agent":
          index = args[4]?.split(/[\\/]+/u).at(-1) === "systemd-run" ? 4 : 3;
          break;
        case "t3-claude":
          index = 4;
          break;
        case "t3-acp-cgroup-wrapper":
          index = 5;
          break;
        default:
          return { command, args };
      }
    } else break;
    const nested = args[index];
    if (nested === undefined) break;
    command = nested;
    args = args.slice(index + 1);
  }
  return { command, args };
}

/**
 * Applies `proxy` to a child process env object for callers that bypass `ChildProcessSpawner`
 * (such as node-pty terminals and Windows Claude SDK spawns).
 */
export function applyLiveGlobalProxyToChildEnv(input: {
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly proxy: ProxySettings | undefined;
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly extendEnv?: boolean;
}): NodeJS.ProcessEnv {
  const extendEnv = input.extendEnv ?? false;
  const baseEnv: NodeJS.ProcessEnv = extendEnv
    ? { ...input.hostEnv, ...input.env }
    : { ...input.env };
  if (!hasActiveGlobalProxy(input.proxy)) return baseEnv;
  const effective = unwrapEffectiveCommand(input.command, input.args);
  const explicitOverrideNames = detectExplicitProxyOverrideNames(
    input.env,
    input.hostEnv,
    extendEnv,
  );
  const withProxy = applyGlobalProxyEnv(baseEnv, input.proxy, {
    platform: input.platform,
    command: effective.command,
    args: effective.args,
    explicitOverrideNames,
  });
  return stripOppositeCaseProxyVarsForOverrides(withProxy, explicitOverrideNames, input.platform);
}

type ChildProcessEnvRecord = Readonly<
  Record<string, string | Redacted.Redacted<string> | undefined>
>;

function extractPlainEnvEntries(env: ChildProcessEnvRecord | undefined): {
  readonly plain: NodeJS.ProcessEnv;
  readonly redacted: Record<string, Redacted.Redacted<string>>;
} {
  const plain: NodeJS.ProcessEnv = {};
  const redacted: Record<string, Redacted.Redacted<string>> = {};
  if (env === undefined) return { plain, redacted };
  for (const [key, value] of Object.entries(env)) {
    if (Redacted.isRedacted(value)) redacted[key] = value;
    else plain[key] = value;
  }
  return { plain, redacted };
}

function withProxyOnStandardCommand(
  input: ChildProcess.StandardCommand,
  proxy: ProxySettings,
  hostEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ChildProcess.StandardCommand {
  if (!hasActiveGlobalProxy(proxy)) return input;
  const rawArgs = input.args.map(unwrapArg);
  const effective = unwrapEffectiveCommand(input.command, rawArgs);
  // Effect replaces the environment when a command supplies one, unless it opts into merging.
  const extendEnv = input.options.env === undefined || input.options.extendEnv === true;
  const { plain, redacted } = extractPlainEnvEntries(input.options.env);
  const explicitOverrideNames = detectExplicitProxyOverrideNames(
    input.options.env,
    hostEnv,
    extendEnv,
  );
  // Any redacted proxy env var counts as an explicit override and must not be touched.
  const allOverrideNames = [...explicitOverrideNames, ...Object.keys(redacted)];
  const baseEnv: NodeJS.ProcessEnv = extendEnv ? { ...hostEnv, ...plain } : { ...plain };
  const withProxy = applyGlobalProxyEnv(baseEnv, proxy, {
    platform,
    command: effective.command,
    args: effective.args,
    explicitOverrideNames: allOverrideNames,
  });
  const finalPlain = stripOppositeCaseProxyVarsForOverrides(withProxy, allOverrideNames, platform);
  if (finalPlain === baseEnv) return input;
  const finalEnv: Record<string, string | Redacted.Redacted<string> | undefined> = {
    ...finalPlain,
    ...redacted,
  };
  return ChildProcess.make(input.command, input.args, {
    ...input.options,
    env: finalEnv,
    extendEnv: false,
  });
}

function withProxyOnCommand(
  command: ChildProcess.Command,
  proxy: ProxySettings,
  hostEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ChildProcess.Command {
  if (command._tag === "StandardCommand") {
    return withProxyOnStandardCommand(command, proxy, hostEnv, platform);
  }
  return ChildProcess.pipeTo(
    withProxyOnCommand(command.left, proxy, hostEnv, platform),
    withProxyOnCommand(command.right, proxy, hostEnv, platform),
    command.options,
  );
}

/**
 * Wraps the provided `ChildProcessSpawner` so every spawned command gets live Global Proxy env
 * defaults at spawn time, respecting `commandFilter` and explicit per-provider overrides.
 */
export const layerProxySpawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const inner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostEnv = yield* HostProcess.Environment;
    const platform = yield* HostProcess.Platform;
    const proxyRef = yield* LiveGlobalProxyRef;
    if (proxyRef === undefined) return inner;
    return ChildProcessSpawner.make(
      Effect.fn("GlobalProxy.spawn")(function* (command) {
        const proxy = yield* Ref.get(proxyRef);
        return yield* inner.spawn(withProxyOnCommand(command, proxy, hostEnv, platform));
      }),
    );
  }),
);

type OnProxyChanged = (
  affects: (id: ProviderInstanceId) => boolean,
  proxy: ProxySettings,
) => Effect.Effect<void>;

const make = Effect.fn("GlobalProxy.make")(function* (onProxyChanged?: OnProxyChanged) {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const platform = yield* HostProcess.Platform;
  const sharedRef = yield* LiveGlobalProxyRef;
  const settingsChanges = yield* serverSettings.subscribeChanges;
  const initialProxy = yield* serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.proxy),
    Effect.orElseSucceed(() => DEFAULT_PROXY_SETTINGS),
  );
  const proxyRef = sharedRef ?? (yield* Ref.make(initialProxy));
  yield* Ref.set(proxyRef, initialProxy);
  yield* Effect.sync(() => configureOutboundProxyDispatcher(initialProxy));

  // The settings service reloads once its file watcher is armed. Include changes between
  // the early startup read and that reload even if there was no filesystem event.
  const afterStartup = Stream.fromEffect(
    serverSettings.ready.pipe(Effect.andThen(serverSettings.getSettings)),
  ).pipe(Stream.catch(() => Stream.empty));
  yield* Stream.concat(afterStartup, settingsChanges).pipe(
    Stream.runForEach((nextSettings) =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(proxyRef);
        const next = nextSettings.proxy;
        if (Equal.equals(previous, next)) return;
        yield* Ref.set(proxyRef, next);
        if (!hasActiveGlobalProxy(previous) && !hasActiveGlobalProxy(next)) return;
        yield* Effect.sync(() => configureOutboundProxyDispatcher(next));
        if (onProxyChanged !== undefined) {
          const affects = (id: ProviderInstanceId) => {
            const explicitOverrideNames = nextSettings.providerInstances[id]?.environment?.map(
              ({ name }) => name,
            );
            const options = { platform, explicitOverrideNames };
            const before = applyGlobalProxyEnv({}, previous, options);
            const after = applyGlobalProxyEnv({}, next, options);
            return (
              !Equal.equals(before, after) ||
              (Object.keys(after).length > 0 &&
                !Equal.equals(previous.commandFilter, next.commandFilter))
            );
          };
          yield* onProxyChanged(affects, next).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to refresh providers after proxy settings change", {
                cause,
              }),
            ),
          );
        }
      }),
    ),
    Effect.forkScoped,
  );

  return GlobalProxy.of({ get: Ref.get(proxyRef) });
});

export const layer = (onProxyChanged?: OnProxyChanged) =>
  Layer.effect(GlobalProxy, make(onProxyChanged));
