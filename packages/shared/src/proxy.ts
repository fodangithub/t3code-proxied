import { DEFAULT_PROXY_NO_PROXY, type ProxySettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import type * as Ref from "effect/Ref";

const LOOPBACK_NO_PROXY_ENTRIES = ["localhost", "127.0.0.1", "::1"] as const;

/**
 * Holds the live Global Proxy so provider packages can read the current settings without depending
 * on the server's settings service. Undefined until a server installs one.
 */
export class LiveProxySettingsRef extends Context.Reference<Ref.Ref<ProxySettings> | undefined>(
  "t3/proxy/LiveProxySettingsRef",
  { defaultValue: () => undefined },
) {}

const explicitProxyNames = Symbol("explicitProxyNames");

type ProxyEnvGroup = "http" | "https" | "noProxy";

const PROXY_ENV_GROUP_KEYS: Readonly<
  Record<ProxyEnvGroup, readonly [upper: string, lower: string]>
> = {
  http: ["HTTP_PROXY", "http_proxy"],
  https: ["HTTPS_PROXY", "https_proxy"],
  noProxy: ["NO_PROXY", "no_proxy"],
};

const PROXY_ENV_GROUP_BY_UPPER: ReadonlyMap<string, ProxyEnvGroup> = new Map([
  ["HTTP_PROXY", "http"],
  ["HTTPS_PROXY", "https"],
  ["NO_PROXY", "noProxy"],
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

const GIT_GLOBAL_BOOLEAN_FLAGS = new Set([
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-optional-locks",
  "--no-advice",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

export function hasActiveGlobalProxy(proxy: ProxySettings | undefined): proxy is ProxySettings {
  return (
    proxy !== undefined &&
    proxy.enabled &&
    (proxy.httpProxy.trim().length > 0 || proxy.httpsProxy.trim().length > 0)
  );
}

export function effectiveServerNoProxy(noProxy: string): string {
  const entries: Array<string> = [];
  const seen = new Set<string>();
  const add = (entry: string) => {
    const trimmed = entry.trim();
    if (trimmed.length === 0) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(trimmed);
  };
  for (const loopback of LOOPBACK_NO_PROXY_ENTRIES) {
    add(loopback);
  }
  for (const raw of noProxy.split(",")) {
    add(raw);
  }
  return entries.join(",");
}

export function buildChromiumProxyConfig(proxy: ProxySettings | undefined):
  | { readonly mode: "system" }
  | {
      readonly mode: "fixed_servers";
      readonly proxyRules: string;
      readonly proxyBypassRules: string;
    } {
  if (!hasActiveGlobalProxy(proxy)) {
    return { mode: "system" };
  }
  const rules: Array<string> = [];
  const httpProxy = proxy.httpProxy.trim();
  const httpsProxy = proxy.httpsProxy.trim();
  if (httpProxy.length > 0) rules.push(`http=${httpProxy}`);
  if (httpsProxy.length > 0) rules.push(`https=${httpsProxy}`);
  const bypassEntries = effectiveServerNoProxy(proxy.noProxy || DEFAULT_PROXY_NO_PROXY)
    .split(",")
    .map((entry) => (entry === "::1" ? "[::1]" : entry));
  return {
    mode: "fixed_servers",
    proxyRules: rules.join(";"),
    proxyBypassRules: bypassEntries.join(","),
  };
}

function commandBasename(command: string, platform: NodeJS.Platform): string {
  const trimmed = command.trim();
  const segments = trimmed.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  const rawBase = segments.at(-1) ?? trimmed;
  if (platform === "win32") {
    return rawBase.replace(/\.(?:exe|cmd|bat|com)$/iu, "");
  }
  return rawBase;
}

function stripLeadingGitGlobalFlags(args: ReadonlyArray<string>): ReadonlyArray<string> {
  let index = 0;
  while (index < args.length) {
    const token = args[index]!;
    if (token === "--") {
      return args.slice(index + 1);
    }
    if (!token.startsWith("-")) {
      return args.slice(index);
    }
    if (GIT_GLOBAL_BOOLEAN_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      index += 2;
      continue;
    }
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0 && GIT_GLOBAL_VALUE_FLAGS.has(token.slice(0, eqIndex))) {
      index += 1;
      continue;
    }
    if (token.startsWith("-C") && token.length > 2) {
      index += 1;
      continue;
    }
    if (token.startsWith("-c") && token.length > 2) {
      index += 1;
      continue;
    }
    return args.slice(index);
  }
  return [];
}

export function normalizeCommandForProxyFilter(
  command: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): string {
  const base = commandBasename(command, platform);
  const normalizedArgs = base.toLowerCase() === "git" ? stripLeadingGitGlobalFlags(args) : args;
  const parts = [base, ...normalizedArgs].filter((part) => part.length > 0);
  return parts.join(" ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function matchesSinglePattern(
  rawPattern: string,
  normalizedCommand: string,
  caseInsensitive: boolean,
): boolean {
  const pattern = rawPattern.trim();
  if (pattern.length === 0) return false;

  const target = caseInsensitive ? normalizedCommand.toLowerCase() : normalizedCommand;
  const candidate = caseInsensitive ? pattern.toLowerCase() : pattern;

  // Bare binary name (e.g. `gh`) matches both bare `gh` and `gh <args>`.
  if (!/\s/u.test(candidate) && !candidate.includes("*")) {
    return target === candidate || target.startsWith(`${candidate} `);
  }

  // A trailing ` *` (e.g. `git commit *`) also matches zero extra arguments (`git commit`).
  const hasTrailingSpaceWildcard = /\s+\*$/u.test(candidate);
  const body = hasTrailingSpaceWildcard ? candidate.replace(/\s+\*$/u, "") : candidate;
  const regexBody = body.split("*").map(escapeRegExp).join(".*");
  const regex = new RegExp(
    hasTrailingSpaceWildcard ? `^${regexBody}(?:\\s.*)?$` : `^${regexBody}$`,
    "u",
  );
  return regex.test(target);
}

export function matchesProxyCommandFilter(
  patterns: ReadonlyArray<string>,
  command: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform,
): boolean {
  if (patterns.length === 0 || command.trim().length === 0) return false;
  const normalized = normalizeCommandForProxyFilter(command, args, platform);
  if (normalized.length === 0) return false;
  const caseInsensitive = platform === "win32";
  return patterns.some((pattern) => matchesSinglePattern(pattern, normalized, caseInsensitive));
}

function proxyEnvGroupForName(name: string): ProxyEnvGroup | undefined {
  return PROXY_ENV_GROUP_BY_UPPER.get(name.toUpperCase());
}

function collectProxyOverrideGroups(names: Iterable<string>): ReadonlySet<ProxyEnvGroup> {
  const groups = new Set<ProxyEnvGroup>();
  for (const name of names) {
    const group = proxyEnvGroupForName(name);
    if (group !== undefined) groups.add(group);
  }
  return groups;
}

export function applyGlobalProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxy: ProxySettings | undefined,
  options: {
    readonly platform: NodeJS.Platform;
    readonly command?: string | undefined;
    readonly args?: ReadonlyArray<string> | undefined;
    readonly explicitOverrideNames?: Iterable<string> | undefined;
  },
): NodeJS.ProcessEnv {
  if (!hasActiveGlobalProxy(proxy)) {
    return baseEnv;
  }
  if (
    options.command !== undefined &&
    matchesProxyCommandFilter(
      proxy.commandFilter,
      options.command,
      options.args ?? [],
      options.platform,
    )
  ) {
    return baseEnv;
  }

  const overriddenGroups =
    options.explicitOverrideNames !== undefined
      ? collectProxyOverrideGroups(options.explicitOverrideNames)
      : new Set<ProxyEnvGroup>();

  const values: Readonly<Record<ProxyEnvGroup, string>> = {
    http: proxy.httpProxy.trim(),
    https: proxy.httpsProxy.trim(),
    noProxy: effectiveServerNoProxy(proxy.noProxy),
  };

  const windows = options.platform === "win32";
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  let changed = false;

  for (const group of ["http", "https", "noProxy"] as const) {
    if (overriddenGroups.has(group)) continue;
    const value = values[group];
    if (value.length === 0) continue;
    const [upper, lower] = PROXY_ENV_GROUP_KEYS[group];
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === upper) {
          delete next[inherited];
        }
      }
      next[upper] = value;
      changed = true;
    } else {
      next[upper] = value;
      next[lower] = value;
      changed = true;
    }
  }

  return changed ? next : baseEnv;
}

/**
 * Strips the opposite-case proxy variable on POSIX when an explicit override sets one case
 * (for example, `HTTPS_PROXY=""` opts a provider out even if `https_proxy` was inherited).
 */
export function stripOppositeCaseProxyVarsForOverrides(
  env: NodeJS.ProcessEnv,
  overrideNames: Iterable<string>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform === "win32") return env;
  const explicitlyNamed = new Set(overrideNames);
  const groups = collectProxyOverrideGroups(explicitlyNamed);
  if (groups.size === 0) return env;
  const next: NodeJS.ProcessEnv = { ...env };
  let changed = false;
  for (const group of groups) {
    const [upper, lower] = PROXY_ENV_GROUP_KEYS[group];
    if (explicitlyNamed.has(upper) && !explicitlyNamed.has(lower) && lower in next) {
      delete next[lower];
      changed = true;
    }
    if (explicitlyNamed.has(lower) && !explicitlyNamed.has(upper) && upper in next) {
      delete next[upper];
      changed = true;
    }
  }
  return changed ? next : env;
}

/** Returns the proxy variable names currently active in `proxy` for display hints. */
export function activeGlobalProxyEnvNames(proxy: ProxySettings | undefined): ReadonlyArray<string> {
  if (!hasActiveGlobalProxy(proxy)) return [];
  const names: Array<string> = [];
  if (proxy.httpProxy.trim().length > 0) names.push("HTTP_PROXY");
  if (proxy.httpsProxy.trim().length > 0) names.push("HTTPS_PROXY");
  if (proxy.noProxy.trim().length > 0) names.push("NO_PROXY");
  return names;
}

// Adapter environment spreads must keep explicit overrides even when they match the host.
// Symbol keys survive spreads but are never serialized or exported to the child.
export function attachExplicitProxyOverrides(
  env: NodeJS.ProcessEnv,
  explicitVariableNames: Iterable<string>,
): NodeJS.ProcessEnv {
  const names = new Set(readExplicitProxyNames(env));
  for (const name of explicitVariableNames) {
    if (proxyEnvGroupForName(name) !== undefined) names.add(name);
  }
  return names.size === 0 ? env : { ...env, [explicitProxyNames]: names };
}

function readExplicitProxyNames(
  env: { readonly [explicitProxyNames]?: ReadonlySet<string> } & Readonly<Record<string, unknown>>,
) {
  return env[explicitProxyNames];
}

/** Only pass proxy overrides to a shared worker, never the instance's other secrets. */
export function explicitProxyEnvironment(env: NodeJS.ProcessEnv) {
  const overrides: NodeJS.ProcessEnv = {};
  for (const name of readExplicitProxyNames(env) ?? []) overrides[name] = env[name];
  return overrides;
}

/**
 * Detects proxy variable names explicitly set in `commandEnv` so Global Proxy does not overwrite
 * per-provider or per-call overrides (including `""` opt-outs), while still overriding stale
 * host `process.env` values copied into `commandEnv`.
 */
export function detectExplicitProxyOverrideNames(
  commandEnv: Readonly<Record<string, unknown>> | undefined,
  hostEnv: NodeJS.ProcessEnv,
  extendEnv: boolean,
): ReadonlyArray<string> {
  if (!commandEnv) return [];
  const names = new Set(readExplicitProxyNames(commandEnv));
  const hasPathKey = Object.keys(commandEnv).some((key) => key.toUpperCase() === "PATH");
  const isSparseOverlay = extendEnv && !hasPathKey && Object.keys(commandEnv).length < 16;
  for (const [key, value] of Object.entries(commandEnv)) {
    if (proxyEnvGroupForName(key) === undefined) continue;
    if (value === undefined) continue;
    if (isSparseOverlay) {
      names.add(key);
      continue;
    }
    // Full env snapshot: if a proxy var's value differs from hostEnv (including `""`), treat as explicit override.
    if (hostEnv[key] !== value) {
      names.add(key);
    }
  }
  return [...names];
}
