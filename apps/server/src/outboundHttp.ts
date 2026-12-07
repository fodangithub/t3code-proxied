import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import type { ProxySettings } from "@t3tools/contracts";
import { effectiveServerNoProxy, hasActiveGlobalProxy } from "@t3tools/shared/proxy";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);

let customProxyDispatcherInstalled = false;
let preProxyUsedEnvProxy = false;

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

/** Builds a standalone undici dispatcher for an explicit HTTP/HTTPS proxy configuration. */
function createScopedProxyDispatcher(input: {
  readonly httpProxy: string;
  readonly httpsProxy: string;
  readonly noProxy: string;
}): Undici.Dispatcher {
  const undici = requireUndici("undici") as typeof Undici;
  return new undici.EnvHttpProxyAgent({
    httpProxy: input.httpProxy,
    httpsProxy: input.httpsProxy,
    noProxy: effectiveServerNoProxy(input.noProxy),
    allowH2: false,
    // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
    clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
  });
}

/** Sends a single HEAD request through a temporary scoped proxy dispatcher and closes it. */
export async function probeViaProxyDispatcher(input: {
  readonly target: string;
  readonly httpProxy: string;
  readonly httpsProxy: string;
  readonly signal?: AbortSignal;
}): Promise<number> {
  const undici = requireUndici("undici") as typeof Undici;
  const dispatcher = createScopedProxyDispatcher({
    httpProxy: input.httpProxy,
    httpsProxy: input.httpsProxy,
    noProxy: "",
  });
  try {
    const response = await undici.request(input.target, {
      method: "HEAD",
      dispatcher,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    await response.body.dump().catch(() => {});
    return response.statusCode;
  } finally {
    await dispatcher.close().catch(() => {});
  }
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = requireUndici("undici") as typeof Undici;
  // Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
  const usesEnvProxy = undici.getGlobalDispatcher().constructor.name === "EnvHttpProxyAgent";
  customProxyDispatcherInstalled = false;
  undici.setGlobalDispatcher(
    usesEnvProxy
      ? new undici.EnvHttpProxyAgent({
          allowH2: false,
          // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
          clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
        })
      : new undici.Agent({ allowH2: false }),
  );
}

/**
 * Installs or clears the server-wide undici fetch dispatcher for Global Proxy settings.
 * Always keeps loopback (`localhost`, `127.0.0.1`, `::1`) bypassed and stays on HTTP/1.1.
 */
export function configureOutboundProxyDispatcher(proxy: ProxySettings | null | undefined): void {
  const undici = requireUndici("undici") as typeof Undici;
  if (!customProxyDispatcherInstalled) {
    preProxyUsedEnvProxy = undici.getGlobalDispatcher().constructor.name === "EnvHttpProxyAgent";
  }
  const resolved = proxy ?? undefined;
  if (hasActiveGlobalProxy(resolved)) {
    customProxyDispatcherInstalled = true;
    undici.setGlobalDispatcher(
      createScopedProxyDispatcher({
        httpProxy: resolved.httpProxy.trim(),
        httpsProxy: resolved.httpsProxy.trim(),
        noProxy: resolved.noProxy,
      }),
    );
    return;
  }
  customProxyDispatcherInstalled = false;
  undici.setGlobalDispatcher(
    preProxyUsedEnvProxy
      ? new undici.EnvHttpProxyAgent({
          allowH2: false,
          clientFactory: (origin) => new undici.Pool(origin, { allowH2: false }),
        })
      : new undici.Agent({ allowH2: false }),
  );
}

/** Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936). */
export function keepOutboundFetchOnHttp1(): void {
  if (builtinFetchUsesHttp2(process.versions.undici)) installHttp1FetchDispatcher();
}

// @types/node does not declare setTypeOfService yet.
type TypeOfServiceSocket = {
  setTypeOfService?: (this: NodeNet.Socket, typeOfService: number) => NodeNet.Socket;
};

// Bundled undici calls this from a socket callback without catching. On macOS,
// EINVAL after a peer reset must not exit the server over an optional QoS hint.
export function ignoreMacosTypeOfServiceEinval(
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs before ACP dispatch without loading the Effect graph.
  platform = process.platform,
  socketPrototype: TypeOfServiceSocket = NodeNet.Socket.prototype as TypeOfServiceSocket,
): void {
  if (platform !== "darwin") return;
  const setTypeOfService = socketPrototype.setTypeOfService;
  if (typeof setTypeOfService !== "function") return;
  socketPrototype.setTypeOfService = function (...args) {
    try {
      return setTypeOfService.apply(this, args);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EINVAL") return this;
      throw error;
    }
  };
}

/**
 * Node's 250 ms Happy Eyeballs attempt timeout abandons a working-but-slow IPv4
 * connect when IPv6 is advertised but unroutable, which broke the ACP registry
 * fetch. A larger `--network-family-autoselection-attempt-timeout` still wins.
 */
export function extendConnectionAttemptTimeout(): void {
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(
    Math.max(NodeNet.getDefaultAutoSelectFamilyAttemptTimeout(), 1_000),
  );
}
