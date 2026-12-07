import { DEFAULT_PROXY_SETTINGS, type ProxySettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  applyGlobalProxyEnv,
  copyExplicitProxyOverrides,
  detectExplicitProxyOverrideNames,
  hasActiveGlobalProxy,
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

/**
 * Optional reference holding the live proxy Ref so lower-level infrastructure layers
 * (such as the server's ChildProcessSpawner) can read the current Global Proxy without
 * circular layer dependencies on ServerSettingsService.
 */
export class LiveGlobalProxyRef extends Context.Reference<Ref.Ref<ProxySettings> | undefined>(
  "t3/proxy/LiveGlobalProxyRef",
  { defaultValue: () => undefined },
) {}

const unwrapArg = (arg: string | Redacted.Redacted<string>): string =>
  Redacted.isRedacted(arg) ? Redacted.value(arg) : arg;

function unwrapEffectiveCommand(
  command: string,
  args: ReadonlyArray<string>,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  const base = command.split(/[\\/]+/u).at(-1);
  // On Linux, agentScope wraps commands in `systemd-run ... -- <real-command> <real-args>`.
  if (base === "systemd-run") {
    const separator = args.indexOf("--");
    if (separator >= 0 && separator + 1 < args.length) {
      return { command: args[separator + 1]!, args: args.slice(separator + 2) };
    }
  }
  // On POSIX, ClaudeAdapterV2 wraps Claude in `/bin/sh -c <script> t3-claude <cwd> <command> <args>`.
  if (base === "sh" && args[0] === "-c" && args[2] === "t3-claude" && args.length >= 5) {
    return { command: args[4]!, args: args.slice(5) };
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
  copyExplicitProxyOverrides(env as NodeJS.ProcessEnv, plain);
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
  const extendEnv = input.options.extendEnv ?? true;
  const { plain, redacted } = extractPlainEnvEntries(input.options.env);
  const explicitOverrideNames = detectExplicitProxyOverrideNames(
    input.options.env === undefined ? undefined : plain,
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

const make = Effect.fn("GlobalProxy.make")(function* (onProxyChanged?: () => Effect.Effect<void>) {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const sharedRef = yield* LiveGlobalProxyRef;
  const settingsChanges = yield* serverSettings.subscribeChanges;
  const initialProxy = yield* serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.proxy),
    Effect.orElseSucceed(() => DEFAULT_PROXY_SETTINGS),
  );
  const proxyRef = sharedRef ?? (yield* Ref.make(initialProxy));
  yield* Ref.set(proxyRef, initialProxy);
  yield* Effect.sync(() => configureOutboundProxyDispatcher(initialProxy));

  yield* settingsChanges.pipe(
    Stream.runForEach((nextSettings) =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(proxyRef);
        const next = nextSettings.proxy;
        if (Equal.equals(previous, next)) return;
        yield* Ref.set(proxyRef, next);
        yield* Effect.sync(() => configureOutboundProxyDispatcher(next));
        if (onProxyChanged !== undefined) {
          yield* onProxyChanged().pipe(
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

export const layer = (onProxyChanged?: () => Effect.Effect<void>) =>
  Layer.effect(GlobalProxy, make(onProxyChanged));
