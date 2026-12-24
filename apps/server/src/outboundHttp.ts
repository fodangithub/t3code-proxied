// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto has no X.509 parser.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- HttpClient cannot open a raw CONNECT tunnel socket.
import * as NodeHttp from "node:http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- HttpClient cannot open a raw CONNECT tunnel socket.
import * as NodeHttps from "node:https";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import type { ProxySettings } from "@t3tools/contracts/settings";
import { effectiveServerNoProxy, hasActiveGlobalProxy } from "@t3tools/shared/proxy";

import type * as Undici from "undici";

// undici is external to the CLI bundle; Node single-executables can load it from disk only with require.
const requireUndici = NodeModule.createRequire(import.meta.url);
export const loadUndici = () => requireUndici("undici") as typeof Undici;

type Http1Options = Pick<Undici.EnvHttpProxyAgent.Options, "connect" | "proxyTls" | "requestTls">;
let fallbackTls: Http1Options = {};
let customProxy: Undici.EnvHttpProxyAgent.Options | undefined;
let preProxyUsedEnvProxy = false;
let installedDispatcher: Undici.Dispatcher | undefined;

// Node's agent comes from its internal undici copy, so `instanceof` against the npm class is false.
const usesEnvProxy = (undici: typeof Undici) => {
  const current = undici.getGlobalDispatcher();
  return (
    current.constructor.name === "EnvHttpProxyAgent" ||
    (current === installedDispatcher && customProxy !== undefined)
  );
};

function noProxySubnets(noProxy: string | undefined) {
  if (!noProxy?.includes("/")) return undefined;
  let subnets: NodeNet.BlockList | undefined;
  for (const entry of noProxy.split(/[,\s]+/u)) {
    const match = /^(.+)\/(\d{1,3})$/u.exec(entry);
    if (!match) continue;
    const address = match[1]!.replace(/^\[(.*)\]$/u, "$1");
    const family = NodeNet.isIP(address);
    const prefix = Number(match[2]);
    if (!family || prefix > (family === 4 ? 32 : 128)) continue;
    subnets ??= new NodeNet.BlockList();
    subnets.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
  }
  return subnets;
}

/** Node 26 bundles h2-capable undici 8; Node 22/24 and Electron stay on HTTP/1.1 with 6/7. */
export const builtinFetchUsesHttp2 = (bundledUndiciVersion: string | undefined) =>
  Number.parseInt(bundledUndiciVersion ?? "", 10) >= 8;

/** Sends a single HEAD request through a temporary scoped proxy dispatcher and closes it. */
export async function probeViaProxyDispatcher(input: {
  readonly target: string;
  readonly httpProxy: string;
  readonly httpsProxy: string;
  readonly signal?: AbortSignal;
}): Promise<number> {
  const undici = loadUndici();
  const dispatcher = makeHttp1Dispatcher(undici, fallbackTls, {
    httpProxy: input.httpProxy,
    httpsProxy: input.httpsProxy,
    noProxy: effectiveServerNoProxy(""),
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

/**
 * A dispatcher on HTTP/1.1 that follows the same proxy settings as fetch by default.
 * `connect` reaches only connections made from here, never a proxy's side.
 */
export function makeHttp1Dispatcher(
  undici: typeof Undici,
  options: Http1Options = fallbackTls,
  proxy: Undici.EnvHttpProxyAgent.Options | null = usesEnvProxy(undici)
    ? (customProxy ?? {})
    : null,
): Undici.Dispatcher {
  const http1 = { ...options, allowH2: false };
  if (proxy === null) return new undici.Agent(http1);
  const proxied = new undici.EnvHttpProxyAgent({
    ...proxy,
    ...http1,
    // ProxyAgent's connector forces h2 and ignores allowH2; replace it for HTTPS proxies.
    clientFactory: (origin) =>
      new undici.Pool(origin, { allowH2: false, connect: options.proxyTls ?? {} }),
  });
  const subnets = noProxySubnets(proxy.noProxy);
  if (!subnets) return proxied;
  // Undici only matches hostnames. Keep DNS at the proxy and test literal IPs locally.
  const direct = new undici.Agent(http1);
  return new (class extends undici.Dispatcher {
    override dispatch(
      input: Undici.Dispatcher.DispatchOptions,
      handler: Undici.Dispatcher.DispatchHandler,
    ) {
      const host = new URL(String(input.origin)).hostname.replace(/^\[|\]$/gu, "");
      const family = NodeNet.isIP(host);
      const bypass = family && subnets.check(host, family === 4 ? "ipv4" : "ipv6");
      return (bypass ? direct : proxied).dispatch(input, handler);
    }

    override async close(callback?: () => void) {
      await Promise.all([direct.close(), proxied.close()]);
      callback?.();
    }

    override async destroy(error?: Error | null | (() => void), callback?: () => void) {
      const cause = typeof error === "function" ? null : (error ?? null);
      await Promise.all([direct.destroy(cause), proxied.destroy(cause)]);
      (typeof error === "function" ? error : callback)?.();
    }
  })();
}

/** Preserves the EnvHttpProxyAgent installed by --use-env-proxy / NODE_USE_ENV_PROXY. */
export function installHttp1FetchDispatcher(): void {
  const undici = loadUndici();
  customProxy = undefined;
  undici.setGlobalDispatcher(makeHttp1Dispatcher(undici));
}

/**
 * Installs or clears the server-wide undici fetch dispatcher for Global Proxy settings.
 * Always keeps loopback (`localhost`, `127.0.0.1`, `::1`) bypassed and stays on HTTP/1.1.
 */
export function configureOutboundProxyDispatcher(proxy: ProxySettings | null | undefined): void {
  const undici = loadUndici();
  if (!customProxy) {
    preProxyUsedEnvProxy = usesEnvProxy(undici);
  }
  const resolved = proxy ?? undefined;
  const nextProxy = hasActiveGlobalProxy(resolved)
    ? {
        httpProxy: resolved.httpProxy.trim(),
        httpsProxy: resolved.httpsProxy.trim(),
        noProxy: effectiveServerNoProxy(resolved.noProxy),
      }
    : undefined;
  const previous = installedDispatcher;
  installedDispatcher = makeHttp1Dispatcher(
    undici,
    fallbackTls,
    nextProxy ?? (preProxyUsedEnvProxy ? {} : null),
  );
  undici.setGlobalDispatcher(installedDispatcher);
  void previous?.close().catch(() => {});
  customProxy = nextProxy;
}

/** Avoids uncaught idle-timeout errors on h2 streams (https://github.com/nodejs/undici/issues/5936). */
export function keepOutboundFetchOnHttp1(): void {
  if (builtinFetchUsesHttp2(process.versions.undici)) installHttp1FetchDispatcher();
}

/** Mirrors undici's EnvHttpProxyAgent matching, so paths that bypass fetch exempt the same hosts. */
function isNoProxyHost(noProxy: string, hostname: string, port: number): boolean {
  const host = hostname
    .replace(/^\[(.+)\]$/u, "$1")
    .toLowerCase()
    .replace(/\.$/u, "");
  for (const entry of noProxy.split(/[,\s]/u)) {
    if (entry === "") continue;
    const bracketed = /^\[(.+)\]:(\d+)$/u.exec(entry);
    const bare = entry.replace(/^\[(.+)\]$/u, "$1");
    const parsed =
      bracketed ?? ((bare.match(/:/gu) ?? []).length === 1 ? /^(.+):(\d+)$/u.exec(bare) : null);
    const entryPort = parsed === null ? 0 : Number.parseInt(parsed[2]!, 10);
    if (entryPort !== 0 && entryPort !== port) continue;
    const wildcard = entry.charCodeAt(0) === 42;
    const name = (parsed === null ? bare : parsed[1]!)
      .replace(/^\*?\./u, "")
      .replace(/^(.+)\.$/u, "$1")
      .toLowerCase();
    if (name === "*") return true;
    if (!wildcard && host === name) return true;
    if (host.slice(-(name.length + 1)) === `.${name}`) return true;
  }
  const subnets = noProxySubnets(noProxy);
  const family = NodeNet.isIP(host);
  return (
    family !== 0 && subnets !== undefined && subnets.check(host, family === 4 ? "ipv4" : "ipv6")
  );
}

/**
 * The proxy a connection to `host:port` that bypasses fetch must use, or undefined to connect
 * directly. Raw TCP carries no scheme, so an HTTPS proxy wins: it tunnels both.
 */
export function proxyForHost(
  proxy: ProxySettings | undefined,
  hostname: string,
  port: number,
): string | undefined {
  if (!hasActiveGlobalProxy(proxy)) return undefined;
  if (isNoProxyHost(effectiveServerNoProxy(proxy.noProxy), hostname, port)) return undefined;
  const secure = proxy.httpsProxy.trim();
  return secure.length > 0 ? secure : proxy.httpProxy.trim();
}

/** Opens a raw TCP tunnel to `host:port` through an HTTP proxy with CONNECT. */
export function openProxyTunnel(input: {
  readonly proxyUrl: string;
  readonly host: string;
  readonly port: number;
  readonly timeoutMillis?: number;
  readonly signal?: AbortSignal;
}): Promise<NodeNet.Socket> {
  const proxy = new URL(input.proxyUrl);
  const secure = proxy.protocol === "https:";
  const authority = `${NodeNet.isIP(input.host) === 6 ? `[${input.host}]` : input.host}:${input.port}`;
  const credentials =
    proxy.username === "" && proxy.password === ""
      ? undefined
      : `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}`;
  const options: NodeHttps.RequestOptions = {
    host: proxy.hostname,
    port: proxy.port === "" ? (secure ? 443 : 80) : Number(proxy.port),
    method: "CONNECT",
    path: authority,
    // A tunnel socket is handed to the caller; the agent must never pool or reuse it.
    agent: false,
    headers: {
      host: authority,
      ...(credentials === undefined ? {} : { "proxy-authorization": credentials }),
    },
  };
  return new Promise((resolve, reject) => {
    const request = secure ? NodeHttps.request(options) : NodeHttp.request(options);
    const abort = () => request.destroy(new Error(`Proxy CONNECT ${authority} was aborted`));
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.timeoutMillis !== undefined) {
      request.setTimeout(input.timeoutMillis, () =>
        request.destroy(new Error(`Proxy CONNECT ${authority} timed out`)),
      );
    }
    const settle = (error: Error) => {
      input.signal?.removeEventListener("abort", abort);
      reject(error);
    };
    request.once("error", settle);
    // A proxy that refuses the tunnel answers with a normal response instead of an upgrade.
    request.once("response", (response) => {
      request.destroy();
      settle(new Error(`Proxy answered CONNECT ${authority} with ${response.statusCode}`));
    });
    request.once("connect", (response, socket, head) => {
      input.signal?.removeEventListener("abort", abort);
      // The request's timeout listener stays on the tunnel socket; an idle tunnel must not fire it.
      socket.setTimeout(0);
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`Proxy answered CONNECT ${authority} with ${response.statusCode}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    request.end();
  });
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

type CaStore = {
  getCACertificates: typeof NodeTls.getCACertificates;
  setDefaultCACertificates?: typeof NodeTls.setDefaultCACertificates | undefined;
};

/** Add the OS roots that a corporate proxy or private server may rely on. */
export function trustSystemCertificates(tls: CaStore = NodeTls): void {
  const current = tls.getCACertificates("default");
  // With --use-openssl-ca only NODE_EXTRA_CA_CERTS is enumerable. Replacing it drops OpenSSL roots.
  if (current.length <= tls.getCACertificates("extra").length) return;
  const known = new Set(current);
  // oxlint-disable-next-line effecttsgo/global-date -- TLS is configured before the CLI runtime starts.
  const now = Date.now();
  // An expired issuer in the trust store can shadow a valid chain sent by the server.
  const added = tls
    .getCACertificates("system")
    .filter(
      (cert) =>
        !known.has(cert) && new NodeCrypto.X509Certificate(cert).validToDate.getTime() > now,
    );
  if (added.length === 0) return;
  const ca = [...current, ...added];
  if (tls.setDefaultCACertificates) {
    tls.setDefaultCACertificates(ca);
    return;
  }
  // Node 22.16-22.18 and 23 need fetch to carry the CAs on direct, proxy and tunneled connections.
  const undici = loadUndici();
  fallbackTls = { connect: { ca }, proxyTls: { ca }, requestTls: { ca } };
  undici.setGlobalDispatcher(makeHttp1Dispatcher(undici));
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
