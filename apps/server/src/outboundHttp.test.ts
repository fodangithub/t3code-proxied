// oxlint-disable-next-line effecttsgo/node-builtin-import -- A local CONNECT proxy fixture hands over a raw socket.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { it } from "@effect/vitest";
import type { ProxySettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  configureOutboundProxyDispatcher,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  openProxyTunnel,
  proxyForHost,
  trustSystemCertificates,
} from "./outboundHttp.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

describe("trustSystemCertificates", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves OpenSSL trust when only extra certificates are enumerable", () => {
    trustSystemCertificates({
      getCACertificates: (type) =>
        type === "system" ? [TEST_CERT] : [NodeTls.rootCertificates[0]!],
      setDefaultCACertificates: () => expect.unreachable("OpenSSL roots cannot be replaced"),
    });
  });

  it("skips an expired system CA", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2127, 0, 1) });
    try {
      trustSystemCertificates({
        getCACertificates: (type) => {
          if (type === "system") return [TEST_CERT];
          return type === "default" ? [NodeTls.rootCertificates[0]!] : [];
        },
        setDefaultCACertificates: () => expect.unreachable("The only new CA has expired"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect.each([
    { path: "Node TLS", fallback: false },
    { path: "the HTTP/1.1 proxy dispatcher", fallback: true },
  ])("trusts a system-only CA via $path", ({ fallback }) =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates(defaultCaCertificates);
      vi.stubEnv("no_proxy", "127.0.0.1");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      expect(yield* Effect.flip(versionViaBuiltinFetch())).toMatchObject({
        reason: {
          _tag: "TransportError",
          cause: { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } },
        },
      });
      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [TEST_CERT] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: fallback ? undefined : NodeTls.setDefaultCACertificates,
      });
      configureOutboundProxyDispatcher(null);
      const version = yield* versionViaBuiltinFetch();
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
      if (fallback) expect(version).toBe("1.1");
    }).pipe(Effect.scoped),
  );
});

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });
});

const listen = (server: NodeNet.Server) =>
  new Promise<number>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port));
  });

const close = (server: NodeNet.Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

const readBytes = (socket: NodeNet.Socket, length: number) =>
  new Promise<Buffer>((resolve) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size < length) return;
      socket.off("data", onData);
      resolve(Buffer.concat(chunks));
    };
    socket.on("data", onData);
  });

const startConnectProxy = (
  onConnect: (request: NodeHttp.IncomingMessage, client: NodeNet.Socket, head: Buffer) => void,
) => {
  const server = NodeHttp.createServer((_request, response) => {
    response.writeHead(405).end();
  });
  const clients = new Set<NodeNet.Socket>();
  server.on("connect", (request, client, head) => {
    // An abandoned CONNECT leaves a socket the server no longer tracks, so close() would wait.
    clients.add(client as NodeNet.Socket);
    onConnect(request, client as NodeNet.Socket, head);
  });
  return listen(server).then((port) => ({
    port,
    close: async () => {
      for (const client of clients) client.destroy();
      await close(server);
    },
  }));
};

describe("openProxyTunnel", () => {
  it("tunnels to the target and keeps the bytes that arrive with the proxy's 200", async () => {
    const target = NodeNet.createServer((socket) => {
      socket.on("data", (chunk: Buffer) =>
        socket.write(Buffer.concat([Buffer.from("echo:"), chunk])),
      );
    });
    const targetPort = await listen(target);
    const proxy = await startConnectProxy((request, client, head) => {
      const [host, port] = (request.url ?? "").split(":");
      const upstream = NodeNet.connect(Number(port), host ?? "", () => {
        // The extra bytes share the response's segment, so they reach the client as the head.
        client.write("HTTP/1.1 200 Connection Established\r\n\r\nEARLY");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      client.on("close", () => upstream.destroy());
    });
    const socket = await openProxyTunnel({
      proxyUrl: `http://127.0.0.1:${proxy.port}`,
      host: "127.0.0.1",
      port: targetPort,
    });
    socket.write("ping");
    expect((await readBytes(socket, 14)).toString()).toBe("EARLYecho:ping");
    socket.destroy();
    await Promise.all([close(target), proxy.close()]);
  });

  it("rejects a tunnel the proxy refuses", async () => {
    const proxy = await startConnectProxy((_request, client) => {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    await expect(
      openProxyTunnel({
        proxyUrl: `http://127.0.0.1:${proxy.port}`,
        host: "example.test",
        port: 443,
      }),
    ).rejects.toThrow(/403/u);
    await proxy.close();
  });

  it("authenticates with the credentials in the proxy URL", async () => {
    let authorization: string | undefined;
    const proxy = await startConnectProxy((request, client) => {
      authorization = request.headers["proxy-authorization"];
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    });
    await expect(
      openProxyTunnel({
        proxyUrl: `http://user:pa%40ss@127.0.0.1:${proxy.port}`,
        host: "example.test",
        port: 443,
      }),
    ).rejects.toThrow(/407/u);
    expect(authorization).toBe(`Basic ${Buffer.from("user:pa@ss").toString("base64")}`);
    await proxy.close();
  });

  it("gives up when the proxy never answers", async () => {
    const proxy = await startConnectProxy(() => undefined);
    await expect(
      openProxyTunnel({
        proxyUrl: `http://127.0.0.1:${proxy.port}`,
        host: "example.test",
        port: 443,
        timeoutMillis: 50,
      }),
    ).rejects.toThrow(/timed out/u);
    await proxy.close();
  });
});

describe("proxyForHost", () => {
  const proxy = {
    enabled: true,
    httpProxy: "http://plain.test:8080",
    httpsProxy: "http://secure.test:8443",
    noProxy: "example.com, *.internal.test, 10.0.0.0/8",
    commandFilter: [],
  } satisfies ProxySettings;

  it("keeps loopback and every listed exemption direct", () => {
    for (const host of [
      "127.0.0.1",
      "localhost",
      "::1",
      "example.com",
      "api.example.com",
      "cdn.internal.test",
      "10.1.2.3",
    ]) {
      expect(proxyForHost(proxy, host, 443)).toBeUndefined();
    }
  });

  it("sends every other host through the proxy", () => {
    expect(proxyForHost(proxy, "api.other.test", 443)).toBe("http://secure.test:8443");
    // `*.internal.test` covers subdomains only, never the apex.
    expect(proxyForHost(proxy, "internal.test", 443)).toBe("http://secure.test:8443");
    expect(proxyForHost({ ...proxy, httpsProxy: "" }, "api.other.test", 80)).toBe(
      "http://plain.test:8080",
    );
    expect(proxyForHost(undefined, "api.other.test", 443)).toBeUndefined();
    expect(proxyForHost({ ...proxy, enabled: false }, "api.other.test", 443)).toBeUndefined();
  });
});
