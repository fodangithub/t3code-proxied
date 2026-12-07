import { DEFAULT_PROXY_SETTINGS, type ProxySettings } from "@t3tools/contracts";
import { buildChromiumProxyConfig } from "@t3tools/shared/proxy";
import { parsePersistedServerProxySettings } from "@t3tools/shared/serverSettings";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";

const { logWarning: logDesktopProxyWarning } =
  DesktopObservability.makeComponentLogger("desktop-proxy");

const readPersistedProxy = Effect.fn("DesktopProxy.readPersistedProxy")(function* (
  settingsPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
  return Option.isSome(raw) ? parsePersistedServerProxySettings(raw.value) : DEFAULT_PROXY_SETTINGS;
});

class DesktopProxyApplyError extends Schema.TaggedError<DesktopProxyApplyError>()(
  "DesktopProxyApplyError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to apply desktop session proxy configuration.";
  }
}

const applyChromiumProxy = Effect.fn("DesktopProxy.applyChromiumProxy")(function* (
  proxy: ProxySettings,
) {
  const config = buildChromiumProxyConfig(proxy);
  yield* Effect.tryPromise({
    try: () => Electron.session.defaultSession.setProxy(config),
    catch: (cause) => new DesktopProxyApplyError({ cause }),
  }).pipe(
    Effect.catchTags({
      DesktopProxyApplyError: (error) =>
        logDesktopProxyWarning("failed to apply desktop session proxy", { cause: error.cause }),
    }),
  );
});

/**
 * Syncs the local environment's `settings.json` proxy config to Electron's default session
 * so `electron-updater` checks and downloads route through the configured Global Proxy.
 * Leaves separate remote-preview partitions (managed by `LoopbackTunnel`) untouched.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const electronApp = yield* ElectronApp.ElectronApp;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const settingsPath = environment.serverSettingsPath;
    const settingsDir = path.dirname(settingsPath);
    const settingsFileName = path.basename(settingsPath);

    yield* electronApp.whenReady.pipe(Effect.ignore);

    const lastApplied = yield* Ref.make<ProxySettings | null>(null);
    const syncOnce = Effect.fn("DesktopProxy.syncOnce")(function* () {
      const next = yield* readPersistedProxy(settingsPath);
      const previous = yield* Ref.get(lastApplied);
      if (previous !== null && Equal.equals(previous, next)) return;
      yield* Ref.set(lastApplied, next);
      yield* applyChromiumProxy(next);
    });

    yield* syncOnce();

    if (yield* fs.exists(settingsDir).pipe(Effect.orElseSucceed(() => false))) {
      yield* fs.watch(settingsDir).pipe(
        Stream.filter((event) => path.basename(event.path) === settingsFileName),
        Stream.debounce("250 millis"),
        Stream.runForEach(() => syncOnce()),
        Effect.catchCause((cause) =>
          logDesktopProxyWarning("desktop proxy settings watcher stopped", { cause }),
        ),
        Effect.forkScoped,
      );
    }
  }),
);
