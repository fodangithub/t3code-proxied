import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProxyCheckResult } from "@t3tools/contracts/server";
import { DEFAULT_PROXY_NO_PROXY, type ProxySettings } from "@t3tools/contracts/settings";
import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { type MessageResolver } from "../../../i18n/messages";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  ConnectionStatusDot,
  type ConnectionStatusDotState,
} from "../../connection/ConnectionStatusDot";
import type { SettingsTarget } from "../settings-environment-filter";
import { managedSettingReason, resolveMobileSettingsTargets } from "../settings-scoped-server";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

const PROXY_MANAGED_PATHS = [
  "proxy",
  "proxy.enabled",
  "proxy.httpProxy",
  "proxy.httpsProxy",
  "proxy.noProxy",
  "proxy.commandFilter",
] as const;

const PROXY_URL_PLACEHOLDER = "http://127.0.0.1:8080";
const PROXY_COMMAND_FILTER_PLACEHOLDER = "git commit *\ngh";

interface ProxyDraft {
  readonly enabled: boolean;
  readonly httpProxy: string;
  readonly httpsProxy: string;
  readonly noProxy: string;
  readonly commandFilterText: string;
}

type ProxyCheckDisplayState =
  | { readonly kind: "checking" }
  | { readonly kind: "result"; readonly result: ProxyCheckResult }
  | { readonly kind: "error"; readonly message: string };

function toProxyDraft(proxy: ProxySettings): ProxyDraft {
  return {
    enabled: proxy.enabled,
    httpProxy: proxy.httpProxy,
    httpsProxy: proxy.httpsProxy,
    noProxy: proxy.noProxy,
    commandFilterText: proxy.commandFilter.join("\n"),
  };
}

function parseCommandFilterText(text: string): ReadonlyArray<string> {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function stringArraysEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isValidProxyUrl(value: string): boolean {
  if (value === "") return true;
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function proxyCheckStatus(
  state: ProxyCheckDisplayState,
  resolve: MessageResolver,
): { readonly dot: ConnectionStatusDotState; readonly label: string } {
  if (state.kind === "checking") {
    return { dot: "connecting", label: resolve(msg("Checking…")) };
  }
  if (state.kind === "error") {
    return { dot: "error", label: state.message };
  }
  const { result } = state;
  switch (result._tag) {
    case "Connected":
      return {
        dot: "connected",
        label: resolve(msg`Connected · ${{ ms: Math.round(result.latencyMs) }} ms`),
      };
    case "AuthRequired":
      return { dot: "error", label: resolve(msg("Auth required")) };
    case "Rejected":
      return {
        dot: "error",
        label: resolve(msg`Rejected · HTTP ${{ status: result.status }}`),
      };
    case "Unreachable":
      return {
        dot: "error",
        label: result.timedOut ? resolve(msg("Timed out")) : resolve(msg("Unreachable")),
      };
    case "InvalidUrl":
      return { dot: "error", label: resolve(msg("Invalid URL")) };
  }
}

export function ProxySettingsSection(props: {
  readonly targets: readonly SettingsTarget[];
  readonly projectSelected: boolean;
}) {
  const gt = useGT();
  const target = props.targets[0];
  if (props.projectSelected || props.targets.length !== 1 || target === undefined) {
    return (
      <SettingsSection title={gt`Proxy`}>
        <View className="px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {props.projectSelected ? (
              <T>
                Environment-wide setting. Select All projects and one environment to configure proxy
                settings.
              </T>
            ) : (
              <T>Proxy settings apply per environment. Select one environment to configure it.</T>
            )}
          </Text>
        </View>
      </SettingsSection>
    );
  }
  return <ProxySettingsForm key={target.environmentId} target={target} />;
}

function ProxySettingsForm(props: { readonly target: SettingsTarget }) {
  const gt = useGT();
  const m = useMessages();
  const { target } = props;
  const saved = target.serverConfig.settings.proxy;
  const canManageProviders = useEnvironmentScope(target.environmentId, AuthProvidersManageScope);
  const canCheckPermission = useAtomValue(
    serverEnvironment.checkProxy.permissionAtom(target.environmentId),
  );
  const canCheck =
    target.serverConfig.environment.capabilities.proxyCheck === true &&
    canManageProviders &&
    canCheckPermission;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save proxy settings",
    reportFailure: false,
  });
  const checkProxy = useAtomCommand(serverEnvironment.checkProxy, {
    label: "check proxy",
    reportFailure: false,
  });

  const [draft, setDraft] = useState<ProxyDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: "error" | "muted";
    readonly text: string;
  } | null>(null);
  const [checkRecord, setCheckRecord] = useState<{
    readonly httpProxy: string;
    readonly httpsProxy: string;
    readonly state: ProxyCheckDisplayState;
  } | null>(null);
  const checkAttempt = useRef(0);

  const policy = target.serverConfig.managedPolicy;
  const enabledLocked =
    isManagedSettingPath(policy, "proxy") || isManagedSettingPath(policy, "proxy.enabled");
  const httpProxyLocked =
    isManagedSettingPath(policy, "proxy") || isManagedSettingPath(policy, "proxy.httpProxy");
  const httpsProxyLocked =
    isManagedSettingPath(policy, "proxy") || isManagedSettingPath(policy, "proxy.httpsProxy");
  const noProxyLocked =
    isManagedSettingPath(policy, "proxy") || isManagedSettingPath(policy, "proxy.noProxy");
  const commandFilterLocked =
    isManagedSettingPath(policy, "proxy") || isManagedSettingPath(policy, "proxy.commandFilter");
  const allLocked =
    enabledLocked && httpProxyLocked && httpsProxyLocked && noProxyLocked && commandFilterLocked;
  const managedReason = managedSettingReason(
    resolveMobileSettingsTargets([target], null),
    PROXY_MANAGED_PATHS,
    m,
  );

  const values = draft ?? toProxyDraft(saved);
  const httpProxy = values.httpProxy.trim();
  const httpsProxy = values.httpsProxy.trim();
  const noProxy = values.noProxy.trim();
  const commandFilter = parseCommandFilterText(values.commandFilterText);

  const hasChanges =
    values.enabled !== saved.enabled ||
    httpProxy !== saved.httpProxy ||
    httpsProxy !== saved.httpsProxy ||
    noProxy !== saved.noProxy ||
    !stringArraysEqual(commandFilter, saved.commandFilter);

  const updateDraft = (patch: Partial<ProxyDraft>) => {
    setDraft((previous) => ({ ...(previous ?? toProxyDraft(saved)), ...patch }));
    setFeedback(null);
  };

  const activeCheck =
    checkRecord !== null &&
    checkRecord.httpProxy === httpProxy &&
    checkRecord.httpsProxy === httpsProxy
      ? checkRecord.state
      : null;
  const checking = activeCheck?.kind === "checking";
  const checkDisplay = activeCheck !== null ? proxyCheckStatus(activeCheck, m) : null;

  const handleTest = async () => {
    if (
      !canCheck ||
      checking ||
      saving ||
      (httpProxy.length === 0 && httpsProxy.length === 0) ||
      !readEnvironmentScope(target.environmentId, AuthProvidersManageScope)
    ) {
      return;
    }
    const attemptId = ++checkAttempt.current;
    setCheckRecord({ httpProxy, httpsProxy, state: { kind: "checking" } });
    const response = await checkProxy({
      environmentId: target.environmentId,
      input: {
        ...(httpProxy.length > 0 ? { httpProxy } : {}),
        ...(httpsProxy.length > 0 ? { httpsProxy } : {}),
      },
    });
    if (checkAttempt.current !== attemptId) return;
    if (response._tag === "Success") {
      setCheckRecord({
        httpProxy,
        httpsProxy,
        state: { kind: "result", result: response.value },
      });
      return;
    }
    if (isAtomCommandInterrupted(response)) {
      setCheckRecord(null);
      return;
    }
    const error = squashAtomCommandFailure(response);
    setCheckRecord({
      httpProxy,
      httpsProxy,
      state: {
        kind: "error",
        message: error instanceof Error ? error.message : gt`Could not check proxy.`,
      },
    });
  };

  const handleDiscard = () => {
    checkAttempt.current += 1;
    setDraft(null);
    setFeedback(null);
    setCheckRecord(null);
  };

  const handleSave = async () => {
    if (
      !canManageProviders ||
      saving ||
      !hasChanges ||
      allLocked ||
      !readEnvironmentScope(target.environmentId, AuthProvidersManageScope)
    ) {
      return;
    }
    if (!httpProxyLocked && (!isValidProxyUrl(httpProxy) || httpProxy.length > 2048)) {
      setFeedback({
        tone: "error",
        text: gt`Enter a valid http:// or https:// URL for HTTP_PROXY, or leave it empty.`,
      });
      return;
    }
    if (!httpsProxyLocked && (!isValidProxyUrl(httpsProxy) || httpsProxy.length > 2048)) {
      setFeedback({
        tone: "error",
        text: gt`Enter a valid http:// or https:// URL for HTTPS_PROXY, or leave it empty.`,
      });
      return;
    }
    if (!noProxyLocked && noProxy.length > 4096) {
      setFeedback({
        tone: "error",
        text: gt`NO_PROXY must be 4,096 characters or fewer.`,
      });
      return;
    }
    if (
      !commandFilterLocked &&
      (commandFilter.length > 200 || commandFilter.some((pattern) => pattern.length > 256))
    ) {
      setFeedback({
        tone: "error",
        text: gt`Command filter supports up to 200 patterns, each 256 characters or fewer.`,
      });
      return;
    }

    setSaving(true);
    setFeedback(null);
    const result = await updateSettings({
      environmentId: target.environmentId,
      input: {
        patch: {
          proxy: {
            ...(enabledLocked ? {} : { enabled: values.enabled }),
            ...(httpProxyLocked ? {} : { httpProxy }),
            ...(httpsProxyLocked ? {} : { httpsProxy }),
            ...(noProxyLocked ? {} : { noProxy }),
            ...(commandFilterLocked ? {} : { commandFilter }),
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setDraft(null);
      setFeedback({ tone: "muted", text: gt`Saved.` });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setFeedback({
      tone: "error",
      text: error instanceof Error ? error.message : gt`Could not save proxy settings.`,
    });
  };

  return (
    <SettingsSection title={gt`Proxy`} footer={managedReason}>
      {!canManageProviders ? (
        <View className="border-b border-border-subtle px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            <T>
              This connection can view <Var>{target.label}</Var>’s proxy settings, but lacks
              permission to change or test them.
            </T>
          </Text>
        </View>
      ) : null}

      <SettingsSwitchRow
        icon="globe"
        label={gt`Enable global proxy`}
        subtitle={gt`Apply proxy variables to provider CLIs and server HTTP requests.`}
        value={values.enabled}
        disabled={!canManageProviders || saving || enabledLocked}
        onValueChange={(enabled) => updateDraft({ enabled })}
      />

      <View className="gap-4 border-t border-border-subtle px-4 py-3.5">
        <View className="gap-1.5">
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name */}
          <Text className="text-xs font-t3-medium text-foreground-secondary">HTTP_PROXY</Text>
          <AppTextInput
            // oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name
            accessibilityLabel="HTTP_PROXY"
            value={values.httpProxy}
            onChangeText={(text) => updateDraft({ httpProxy: text })}
            placeholder={PROXY_URL_PLACEHOLDER}
            editable={canManageProviders && !saving && !httpProxyLocked}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            className="min-h-11 rounded-xl px-3 py-2.5"
          />
        </View>

        <View className="gap-1.5">
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name */}
          <Text className="text-xs font-t3-medium text-foreground-secondary">HTTPS_PROXY</Text>
          <AppTextInput
            // oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name
            accessibilityLabel="HTTPS_PROXY"
            value={values.httpsProxy}
            onChangeText={(text) => updateDraft({ httpsProxy: text })}
            placeholder={PROXY_URL_PLACEHOLDER}
            editable={canManageProviders && !saving && !httpsProxyLocked}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            className="min-h-11 rounded-xl px-3 py-2.5"
          />
        </View>

        <View className="gap-1.5">
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name */}
          <Text className="text-xs font-t3-medium text-foreground-secondary">NO_PROXY</Text>
          <AppTextInput
            // oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name
            accessibilityLabel="NO_PROXY"
            value={values.noProxy}
            onChangeText={(text) => updateDraft({ noProxy: text })}
            placeholder={DEFAULT_PROXY_NO_PROXY}
            editable={canManageProviders && !saving && !noProxyLocked}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-11 rounded-xl px-3 py-2.5"
          />
          <Text className="text-xs text-foreground-muted">
            <T>
              Comma-separated hosts to bypass. Loopback addresses are always bypassed for T3’s own
              HTTP requests.
            </T>
          </Text>
        </View>

        <View className="gap-1.5">
          <Text className="text-xs font-t3-medium text-foreground-secondary">
            <T>Command filter</T>
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Command filter`}
            value={values.commandFilterText}
            onChangeText={(text) => updateDraft({ commandFilterText: text })}
            placeholder={PROXY_COMMAND_FILTER_PLACEHOLDER}
            editable={canManageProviders && !saving && !commandFilterLocked}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            textAlignVertical="top"
            className="min-h-24 rounded-xl px-3 py-2.5"
          />
          <Text className="text-xs text-foreground-muted">
            <T>One glob pattern per line. Matching commands skip global proxy injection.</T>
          </Text>
        </View>

        {canCheck ? (
          <View className="flex-row flex-wrap items-center justify-between gap-3">
            <View className="min-w-0 flex-1 flex-row items-center gap-2">
              {checkDisplay ? (
                <>
                  <ConnectionStatusDot
                    state={checkDisplay.dot}
                    pulse={activeCheck?.kind === "checking"}
                    size={8}
                  />
                  <Text
                    className={
                      activeCheck?.kind === "error" ||
                      (activeCheck?.kind === "result" && activeCheck.result._tag !== "Connected")
                        ? "min-w-0 flex-1 text-xs text-danger-foreground"
                        : "min-w-0 flex-1 text-xs text-foreground-muted"
                    }
                  >
                    {checkDisplay.label}
                  </Text>
                </>
              ) : null}
            </View>
            <Button
              label={gt`Test`}
              tone="secondary"
              size="compact"
              loading={checking}
              disabled={saving || (httpProxy.length === 0 && httpsProxy.length === 0)}
              onPress={() => void handleTest()}
            />
          </View>
        ) : null}

        {feedback ? (
          <Text
            className={
              feedback.tone === "error"
                ? "text-xs text-danger-foreground"
                : "text-xs text-foreground-muted"
            }
          >
            {feedback.text}
          </Text>
        ) : null}

        <View className="flex-row items-center justify-end gap-2">
          <Button
            label={gt`Discard`}
            tone="secondary"
            size="compact"
            disabled={!hasChanges || saving || !canManageProviders}
            onPress={handleDiscard}
          />
          <Button
            label={saving ? gt`Saving…` : gt`Save`}
            tone="primary"
            size="compact"
            loading={saving}
            disabled={!hasChanges || saving || !canManageProviders || allLocked}
            onPress={() => void handleSave()}
          />
        </View>
      </View>
    </SettingsSection>
  );
}
