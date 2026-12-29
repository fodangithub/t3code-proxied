import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProxyCheckResult } from "@t3tools/contracts/server";
import { DEFAULT_PROXY_NO_PROXY } from "@t3tools/contracts/settings";
import { useState } from "react";
import { mSource, msg, T, useGT, useMessages } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { ManagedNotice } from "../ManagedPolicy";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting, useSettingsSubsection } from "./settingsSearch";
import { useScopedSettings } from "./useScopedSettings";

interface ProxyDraft {
  enabled?: boolean;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
  commandFilterText?: string;
}

type ProxyCheckState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | { readonly kind: "result"; readonly result: ProxyCheckResult };

const isValidProxyInput = (value: string): boolean => {
  const trimmed = value.trim();
  return trimmed === "" || /^https?:\/\/[^\s/]+/i.test(trimmed);
};

function parseCommandFilterLines(text: string): ReadonlyArray<string> {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function sameStringArray(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function checkStatusPresentation(
  state: ProxyCheckState,
  resolve: MessageResolver = mSource,
): { readonly label: string; readonly dot: string } | null {
  if (state.kind === "idle") return null;
  if (state.kind === "checking") {
    return { label: resolve(msg("Checking…")), dot: "bg-warning" };
  }
  const { result } = state;
  switch (result._tag) {
    case "Connected":
      return {
        label: resolve(msg`Connected · ${{ ms: Math.round(result.latencyMs) }} ms`),
        dot: "bg-success",
      };
    case "AuthRequired":
      return { label: resolve(msg("Proxy authentication required")), dot: "bg-destructive" };
    case "Rejected":
      return {
        label: resolve(msg`Rejected · HTTP ${{ status: result.status }}`),
        dot: "bg-destructive",
      };
    case "Unreachable":
      return {
        label: result.timedOut ? resolve(msg("Timed out")) : resolve(msg("Unreachable")),
        dot: "bg-destructive",
      };
    case "InvalidUrl":
      return {
        label: resolve(msg("Enter a valid http:// or https:// proxy URL")),
        dot: "bg-destructive",
      };
  }
}

export function ProxySettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const subsection = useSettingsSubsection();
  const { environment, scope } = useSettingsScope();
  if (scope.kind !== "environment" || !environment) {
    return (
      <SettingsSection {...subsection("proxy")}>
        <div {...setting("global-proxy")}>
          <SettingsScopeNotice target="environment">
            {gt`Choose one environment to configure its global proxy settings.`}
          </SettingsScopeNotice>
        </div>
      </SettingsSection>
    );
  }
  return <ProxySettingsForm key={environment.environmentId} />;
}

function ProxySettingsForm() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const subsection = useSettingsSubsection();
  const { environment } = useSettingsScope();
  const saved = useScopedSettings((settings) => settings.proxy);
  const [draft, setDraft] = useState<ProxyDraft>({});
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [checkState, setCheckState] = useState<ProxyCheckState>({ kind: "idle" });

  const environmentId = environment?.environmentId ?? null;
  const canEdit = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRunCheck = useAtomValue(serverEnvironment.checkProxy.permissionAtom(environmentId));
  const managedPolicy = useManagedPolicy(environmentId);
  const canCheck =
    canRunCheck && environment?.serverConfig?.environment.capabilities.proxyCheck === true;

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const checkProxy = useAtomCommand(serverEnvironment.checkProxy);

  const lockedWhole = isManagedSettingPath(managedPolicy, "proxy");
  const lockedEnabled = lockedWhole || isManagedSettingPath(managedPolicy, "proxy.enabled");
  const lockedHttpProxy = lockedWhole || isManagedSettingPath(managedPolicy, "proxy.httpProxy");
  const lockedHttpsProxy = lockedWhole || isManagedSettingPath(managedPolicy, "proxy.httpsProxy");
  const lockedNoProxy = lockedWhole || isManagedSettingPath(managedPolicy, "proxy.noProxy");
  const lockedFilter = lockedWhole || isManagedSettingPath(managedPolicy, "proxy.commandFilter");
  const anyLocked =
    lockedEnabled || lockedHttpProxy || lockedHttpsProxy || lockedNoProxy || lockedFilter;

  const savedFilterText = saved.commandFilter.join("\n");
  const enabled = draft.enabled ?? saved.enabled;
  const httpProxy = draft.httpProxy ?? saved.httpProxy;
  const httpsProxy = draft.httpsProxy ?? saved.httpsProxy;
  const noProxy = draft.noProxy ?? saved.noProxy;
  const commandFilterText = draft.commandFilterText ?? savedFilterText;
  const commandFilter = parseCommandFilterLines(commandFilterText);

  const httpValid = isValidProxyInput(httpProxy);
  const httpsValid = isValidProxyInput(httpsProxy);
  const hasAnyProxyUrl = httpProxy.trim().length > 0 || httpsProxy.trim().length > 0;

  const changed =
    enabled !== saved.enabled ||
    httpProxy.trim() !== saved.httpProxy ||
    httpsProxy.trim() !== saved.httpsProxy ||
    noProxy.trim() !== saved.noProxy ||
    !sameStringArray(commandFilter, saved.commandFilter);

  const checkPresentation = checkStatusPresentation(checkState, messages);

  const runProxyCheck = async () => {
    if (!environmentId || !canCheck || !hasAnyProxyUrl || !httpValid || !httpsValid) return;
    setCheckState({ kind: "checking" });
    const response = await checkProxy({
      environmentId,
      input: {
        httpProxy: httpProxy.trim(),
        httpsProxy: httpsProxy.trim(),
      },
    });
    if (response._tag === "Success") {
      setCheckState({ kind: "result", result: response.value });
    } else {
      setCheckState({ kind: "result", result: { _tag: "Unreachable", timedOut: false } });
    }
  };

  return (
    <SettingsSection {...subsection("proxy")}>
      {anyLocked && managedPolicy ? (
        <ManagedNotice>
          {gt`Some proxy settings are managed by ${{ organization: managedPolicy.organization }}.`}
        </ManagedNotice>
      ) : null}
      <div {...setting("global-proxy")}>
        <SettingsRow
          title={gt`Global proxy`}
          description={gt`Route T3 updates, provider probes, terminals, VCS CLIs, and provider sessions through HTTP/HTTPS proxy defaults. Per-provider environment variables override these values.`}
          control={
            <Switch
              checked={enabled}
              disabled={saving || !canEdit || lockedEnabled}
              onCheckedChange={(checked) => {
                const next = Boolean(checked);
                setDraft((previous) => {
                  const updated: ProxyDraft = { ...previous, enabled: next };
                  if (next === saved.enabled) delete updated.enabled;
                  return updated;
                });
                setStatusMessage(null);
              }}
              aria-label={gt`Enable global proxy`}
            />
          }
        />
      </div>
      <form
        className="grid gap-4 px-4 py-4 sm:px-5"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!environment || saving || !changed || !httpValid || !httpsValid) return;
          setSaving(true);
          setStatusMessage(null);
          const result = await updateSettings({
            environmentId: environment.environmentId,
            input: {
              patch: {
                proxy: {
                  enabled,
                  httpProxy: httpProxy.trim(),
                  httpsProxy: httpsProxy.trim(),
                  noProxy: noProxy.trim(),
                  commandFilter: [...commandFilter],
                },
              },
            },
          });
          setSaving(false);
          if (result._tag === "Success") {
            setDraft({});
            setStatusMessage(
              gt`Saved. Applies immediately to T3 network requests and new processes.`,
            );
          }
        }}
      >
        {!canEdit && (
          <p className="text-xs text-muted-foreground">
            {environment
              ? gt`This connection lacks permission to manage proxy settings on ${{ environment: environment.label }}.`
              : gt`This connection lacks permission to manage proxy settings on the selected environment.`}
          </p>
        )}

        <div className="grid gap-1.5">
          <Label htmlFor="proxy-http-url">
            <code className="font-mono">HTTP_PROXY</code>
          </Label>
          <Input
            id="proxy-http-url"
            size="sm"
            type="url"
            aria-invalid={!httpValid || undefined}
            placeholder="http://127.0.0.1:8080"
            value={httpProxy}
            disabled={saving || !canEdit || lockedHttpProxy}
            onChange={(event) => {
              const value = event.target.value;
              setDraft((previous) => {
                const updated: ProxyDraft = { ...previous, httpProxy: value };
                if (value.trim() === saved.httpProxy) delete updated.httpProxy;
                return updated;
              });
              setCheckState({ kind: "idle" });
              setStatusMessage(null);
            }}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="proxy-https-url">
            <code className="font-mono">HTTPS_PROXY</code>
          </Label>
          <Input
            id="proxy-https-url"
            size="sm"
            type="url"
            aria-invalid={!httpsValid || undefined}
            placeholder="http://127.0.0.1:8080"
            value={httpsProxy}
            disabled={saving || !canEdit || lockedHttpsProxy}
            onChange={(event) => {
              const value = event.target.value;
              setDraft((previous) => {
                const updated: ProxyDraft = { ...previous, httpsProxy: value };
                if (value.trim() === saved.httpsProxy) delete updated.httpsProxy;
                return updated;
              });
              setCheckState({ kind: "idle" });
              setStatusMessage(null);
            }}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="proxy-no-proxy">
            <code className="font-mono">NO_PROXY</code>
          </Label>
          <Input
            id="proxy-no-proxy"
            size="sm"
            placeholder={DEFAULT_PROXY_NO_PROXY}
            value={noProxy}
            disabled={saving || !canEdit || lockedNoProxy}
            onChange={(event) => {
              const value = event.target.value;
              setDraft((previous) => {
                const updated: ProxyDraft = { ...previous, noProxy: value };
                if (value.trim() === saved.noProxy) delete updated.noProxy;
                return updated;
              });
              setStatusMessage(null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            <T>
              Comma-separated hosts that bypass the proxy. Loopback addresses (
              <code className="font-mono">localhost</code>,{" "}
              <code className="font-mono">127.0.0.1</code>, <code className="font-mono">::1</code>)
              are always bypassed for T3&apos;s own HTTP requests.
            </T>
          </p>
        </div>

        <div className="grid gap-1.5" {...setting("proxy-command-filter")}>
          <Label htmlFor="proxy-command-filter">
            <T>Command filter (bypass proxy injection)</T>
          </Label>
          <Textarea
            id="proxy-command-filter"
            size="sm"
            rows={3}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- literal CLI command pattern examples
            placeholder={"git commit *\ngh"}
            value={commandFilterText}
            disabled={saving || !canEdit || lockedFilter}
            onChange={(event) => {
              const value = event.target.value;
              setDraft((previous) => {
                const updated: ProxyDraft = { ...previous, commandFilterText: value };
                if (sameStringArray(parseCommandFilterLines(value), saved.commandFilter)) {
                  delete updated.commandFilterText;
                }
                return updated;
              });
              setStatusMessage(null);
            }}
          />
          <p className="text-xs text-muted-foreground">
            <T>
              One glob pattern per line. T3-spawned commands matching any pattern (such as{" "}
              <code className="font-mono">git commit *</code> or{" "}
              <code className="font-mono">gh</code>) skip global proxy injection and keep their host
              environment.
            </T>
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {checkPresentation ? (
              <>
                <ConnectionStatusDot dotClassName={checkPresentation.dot} />
                <span>{checkPresentation.label}</span>
              </>
            ) : (
              <p role="status">{statusMessage}</p>
            )}
          </div>
          <div className="flex shrink-0 gap-2">
            {canCheck && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={
                  !hasAnyProxyUrl ||
                  !httpValid ||
                  !httpsValid ||
                  checkState.kind === "checking" ||
                  saving
                }
                onClick={() => void runProxyCheck()}
              >
                <T>Test</T>
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={!changed || saving || !canEdit}
              onClick={() => {
                setDraft({});
                setStatusMessage(null);
                setCheckState({ kind: "idle" });
              }}
            >
              <T>Discard</T>
            </Button>
            <Button
              type="submit"
              size="xs"
              disabled={!changed || saving || !canEdit || !httpValid || !httpsValid}
            >
              {saving ? gt`Saving…` : gt`Save`}
            </Button>
          </div>
        </div>
      </form>
    </SettingsSection>
  );
}
