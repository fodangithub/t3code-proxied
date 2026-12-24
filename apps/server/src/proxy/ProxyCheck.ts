import type { ProxyCheckInput, ProxyCheckResult } from "@t3tools/contracts/server";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { probeViaProxyDispatcher } from "../outboundHttp.ts";
import * as ServerSettings from "../serverSettings.ts";

const CHECK_TIMEOUT = "5 seconds";
const DEFAULT_HTTPS_CHECK_TARGET = "https://registry.npmjs.org/";
const DEFAULT_HTTP_CHECK_TARGET = "http://neverssl.com/";

class ProxyProbeError extends Schema.TaggedError<ProxyProbeError>()("ProxyProbeError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Proxy connectivity probe failed.";
  }
}

export class ProxyCheck extends Context.Service<
  ProxyCheck,
  {
    readonly check: (input: ProxyCheckInput) => Effect.Effect<ProxyCheckResult>;
  }
>()("t3/proxy/ProxyCheck") {}

const isValidHttpProxyUrl = (value: string): boolean => {
  if (value === "") return true;
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return false;
  const parsed = new URL(value);
  return (
    (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
  );
};

const resolveRedactedUrl = (candidate: string, saved: string): string =>
  candidate !== saved && candidate === redactConfiguredUrl(saved) ? saved : candidate;

function extractProxyErrorStatus(cause: unknown): number | undefined {
  if (cause === null || typeof cause !== "object") return undefined;
  const record = cause as {
    readonly statusCode?: unknown;
    readonly message?: unknown;
    readonly cause?: unknown;
  };
  if (typeof record.statusCode === "number") return record.statusCode;
  if (typeof record.message === "string") {
    const match = /\bproxy\b[^()]*\((\d{3})\)/iu.exec(record.message);
    if (match?.[1] !== undefined) return Number.parseInt(match[1], 10);
  }
  if (record.cause !== undefined) return extractProxyErrorStatus(record.cause);
  return undefined;
}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;

  const check = Effect.fn("ProxyCheck.check")(function* (
    input: ProxyCheckInput,
  ): Effect.fn.Return<ProxyCheckResult> {
    const saved = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.proxy),
      Effect.orElseSucceed(() => undefined),
    );
    const rawHttp = (input.httpProxy ?? "").trim();
    const rawHttps = (input.httpsProxy ?? "").trim();
    const httpProxy = saved ? resolveRedactedUrl(rawHttp, saved.httpProxy) : rawHttp;
    const httpsProxy = saved ? resolveRedactedUrl(rawHttps, saved.httpsProxy) : rawHttps;

    if (
      (httpProxy.length === 0 && httpsProxy.length === 0) ||
      !isValidHttpProxyUrl(httpProxy) ||
      !isValidHttpProxyUrl(httpsProxy)
    ) {
      return { _tag: "InvalidUrl" } as const;
    }

    const target = httpsProxy.length > 0 ? DEFAULT_HTTPS_CHECK_TARGET : DEFAULT_HTTP_CHECK_TARGET;
    const startedAt = yield* Clock.currentTimeMillis;

    const outcome = yield* Effect.tryPromise({
      try: (signal) => probeViaProxyDispatcher({ target, httpProxy, httpsProxy, signal }),
      catch: (cause) => new ProxyProbeError({ cause }),
    }).pipe(Effect.withTracerEnabled(false), Effect.timeoutOption(CHECK_TIMEOUT), Effect.result);

    if (Result.isFailure(outcome)) {
      const status = extractProxyErrorStatus(outcome.failure.cause);
      if (status === 407) return { _tag: "AuthRequired" } as const;
      if (status !== undefined) return { _tag: "Rejected", status } as const;
      return { _tag: "Unreachable", timedOut: false } as const;
    }

    if (Option.isNone(outcome.success)) {
      return { _tag: "Unreachable", timedOut: true } as const;
    }

    const status = outcome.success.value;
    if (status === 407) {
      return { _tag: "AuthRequired" } as const;
    }
    if (status >= 500) {
      return { _tag: "Rejected", status } as const;
    }
    const latencyMs = (yield* Clock.currentTimeMillis) - startedAt;
    return { _tag: "Connected", latencyMs } as const;
  });

  return ProxyCheck.of({ check });
});

export const layer = Layer.effect(ProxyCheck, make);
