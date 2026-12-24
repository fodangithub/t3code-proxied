import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ProxyCheckResult } from "@t3tools/contracts/server";
import { DEFAULT_PROXY_NO_PROXY, type ProxySettings } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TextBlock, ToggleRow } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";
import { managedSettingReason, resolveMobileSettingsTargets } from "./scopedServerSettings.ts";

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
): { readonly tone: "warning" | "online" | "danger"; readonly label: string } {
  if (state.kind === "checking") {
    return { tone: "warning", label: resolve(msg("Checking…")) };
  }
  if (state.kind === "error") {
    return { tone: "danger", label: state.message };
  }
  const { result } = state;
  switch (result._tag) {
    case "Connected":
      return {
        tone: "online",
        label: resolve(msg`Connected · ${{ ms: Math.round(result.latencyMs) }} ms`),
      };
    case "AuthRequired":
      return { tone: "danger", label: resolve(msg("Auth required")) };
    case "Rejected":
      return {
        tone: "danger",
        label: resolve(msg`Rejected · HTTP ${{ status: result.status }}`),
      };
    case "Unreachable":
      return {
        tone: "danger",
        label: result.timedOut ? resolve(msg("Timed out")) : resolve(msg("Unreachable")),
      };
    case "InvalidUrl":
      return { tone: "danger", label: resolve(msg("Invalid URL")) };
  }
}

export function ProxySettingsSection(props: {
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly projectSelected: boolean;
}) {
  const m = useMessages();
  const target = props.targets[0];
  if (props.projectSelected || props.targets.length !== 1 || target === undefined) {
    return (
      <GroupedSection title={m(msg("Proxy"))}>
        <TextBlock
          lines={[
            props.projectSelected
              ? m(
                  msg(
                    "Environment-wide setting. Select All projects and one environment to configure proxy settings.",
                  ),
                )
              : m(
                  msg(
                    "Proxy settings apply per environment. Select one environment to configure it.",
                  ),
                ),
          ]}
        />
      </GroupedSection>
    );
  }
  return <ProxySettingsForm key={target.environmentId} target={target} />;
}

function ProxySettingsForm(props: { readonly target: SettingsTarget }) {
  const theme = useTheme();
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

  const [draft, setDraft] = useState<ProxyDraft | null>(null);
  const [formGeneration, setFormGeneration] = useState(0);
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
  const savedSignature = JSON.stringify(saved);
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
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.checkProxy,
      {
        environmentId: target.environmentId,
        input: {
          ...(httpProxy.length > 0 ? { httpProxy } : {}),
          ...(httpsProxy.length > 0 ? { httpsProxy } : {}),
        },
      },
      { label: "check proxy", reportFailure: false },
    );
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
        message: error instanceof Error ? error.message : m(msg("Could not check proxy.")),
      },
    });
  };

  const handleDiscard = () => {
    checkAttempt.current += 1;
    setDraft(null);
    setFeedback(null);
    setCheckRecord(null);
    setFormGeneration((generation) => generation + 1);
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
        text: m(msg("Enter a valid http:// or https:// URL for HTTP_PROXY, or leave it empty.")),
      });
      return;
    }
    if (!httpsProxyLocked && (!isValidProxyUrl(httpsProxy) || httpsProxy.length > 2048)) {
      setFeedback({
        tone: "error",
        text: m(msg("Enter a valid http:// or https:// URL for HTTPS_PROXY, or leave it empty.")),
      });
      return;
    }
    if (!noProxyLocked && noProxy.length > 4096) {
      setFeedback({
        tone: "error",
        text: m(msg("NO_PROXY must be 4,096 characters or fewer.")),
      });
      return;
    }
    if (
      !commandFilterLocked &&
      (commandFilter.length > 200 || commandFilter.some((pattern) => pattern.length > 256))
    ) {
      setFeedback({
        tone: "error",
        text: m(msg("Command filter supports up to 200 patterns, each 256 characters or fewer.")),
      });
      return;
    }

    setSaving(true);
    setFeedback(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      {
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
      },
      { label: "save proxy settings", reportFailure: false },
    );
    setSaving(false);
    if (result._tag === "Success") {
      setDraft(null);
      setFeedback({ tone: "muted", text: m(msg("Saved.")) });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    setFeedback({
      tone: "error",
      text: error instanceof Error ? error.message : m(msg("Could not save proxy settings.")),
    });
  };

  const httpInputDisabled = !canManageProviders || saving || httpProxyLocked;
  const httpsInputDisabled = !canManageProviders || saving || httpsProxyLocked;
  const noProxyInputDisabled = !canManageProviders || saving || noProxyLocked;
  const commandFilterDisabled = !canManageProviders || saving || commandFilterLocked;

  const statusColor =
    checkDisplay?.tone === "online"
      ? theme.online
      : checkDisplay?.tone === "warning"
        ? theme.warningForeground
        : theme.danger;

  return (
    <GroupedSection
      title={m(msg("Proxy"))}
      {...(managedReason === undefined ? {} : { footer: managedReason })}
    >
      {canManageProviders ? null : (
        <TextBlock
          lines={[
            m(
              msg`This connection can view ${{ environment: target.label }}’s proxy settings, but lacks permission to change or test them.`,
            ),
          ]}
        />
      )}

      <ToggleRow
        title={m(msg("Enable global proxy"))}
        description={m(msg("Apply proxy variables to provider CLIs and server HTTP requests."))}
        value={values.enabled}
        disabled={!canManageProviders || saving || enabledLocked}
        onChange={(enabled) => updateDraft({ enabled })}
      />

      <View
        key={`proxy-fields-${formGeneration}-${savedSignature}`}
        layout={{ gap: 14, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}
      >
        <View layout={{ gap: 6 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name */}
            HTTP_PROXY
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
            style={{
              background: theme.inputBackground,
              cornerRadius: 12,
              opacity: httpInputDisabled ? 0.6 : 1,
            }}
          >
            <TextInput
              defaultValue={values.httpProxy}
              placeholder={PROXY_URL_PLACEHOLDER}
              onTextChanged={(change) => updateDraft({ httpProxy: change.text })}
              onBeforeTextChange={(e) => (httpInputDisabled ? e.text : e.proposedText)}
              layout={{ minHeight: 36 }}
            />
          </View>
        </View>

        <View layout={{ gap: 6 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name */}
            HTTPS_PROXY
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
            style={{
              background: theme.inputBackground,
              cornerRadius: 12,
              opacity: httpsInputDisabled ? 0.6 : 1,
            }}
          >
            <TextInput
              defaultValue={values.httpsProxy}
              placeholder={PROXY_URL_PLACEHOLDER}
              onTextChanged={(change) => updateDraft({ httpsProxy: change.text })}
              onBeforeTextChange={(e) => (httpsInputDisabled ? e.text : e.proposedText)}
              layout={{ minHeight: 36 }}
            />
          </View>
        </View>

        <View layout={{ gap: 6 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- environment variable name */}
            NO_PROXY
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6 }}
            style={{
              background: theme.inputBackground,
              cornerRadius: 12,
              opacity: noProxyInputDisabled ? 0.6 : 1,
            }}
          >
            <TextInput
              defaultValue={values.noProxy}
              placeholder={DEFAULT_PROXY_NO_PROXY}
              onTextChanged={(change) => updateDraft({ noProxy: change.text })}
              onBeforeTextChange={(e) => (noProxyInputDisabled ? e.text : e.proposedText)}
              layout={{ minHeight: 36 }}
            />
          </View>
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {m(
              msg(
                "Comma-separated hosts to bypass. Loopback addresses are always bypassed for T3’s own HTTP requests.",
              ),
            )}
          </Text>
        </View>

        <View layout={{ gap: 6 }}>
          <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
            {m(msg("Command filter"))}
          </Text>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}
            style={{
              background: theme.inputBackground,
              cornerRadius: 12,
              opacity: commandFilterDisabled ? 0.6 : 1,
            }}
          >
            <TextInput
              defaultValue={values.commandFilterText}
              placeholder={PROXY_COMMAND_FILTER_PLACEHOLDER}
              multiline
              onTextChanged={(change) => updateDraft({ commandFilterText: change.text })}
              onBeforeTextChange={(e) => (commandFilterDisabled ? e.text : e.proposedText)}
              layout={{ minHeight: 92 }}
            />
          </View>
          <Text fontSize={12} color={theme.secondary} numberOfLines={0}>
            {m(msg("One glob pattern per line. Matching commands skip global proxy injection."))}
          </Text>
        </View>

        {canCheck ? (
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8 }}>
              {checkDisplay ? (
                <>
                  <View
                    layout={{ width: 8, height: 8 }}
                    style={{ background: statusColor, cornerRadius: 4 }}
                  />
                  <Text
                    fontSize={13}
                    color={checkDisplay.tone === "danger" ? theme.danger : theme.secondary}
                    numberOfLines={0}
                    layout={{ flex: 1 }}
                  >
                    {checkDisplay.label}
                  </Text>
                </>
              ) : null}
            </View>
            <Button
              label={m(msg("Test"))}
              tone="secondary"
              compact
              disabled={checking || saving || (httpProxy.length === 0 && httpsProxy.length === 0)}
              onPress={() => void handleTest()}
            />
          </View>
        ) : null}

        {feedback ? (
          <Text
            fontSize={13}
            color={feedback.tone === "error" ? theme.danger : theme.secondary}
            numberOfLines={0}
          >
            {feedback.text}
          </Text>
        ) : null}

        <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button
            label={m(msg("Discard"))}
            tone="secondary"
            compact
            disabled={!hasChanges || saving || !canManageProviders}
            onPress={handleDiscard}
          />
          <Button
            label={saving ? m(msg("Saving…")) : m(msg("Save"))}
            tone="primary"
            compact
            disabled={!hasChanges || saving || !canManageProviders || allLocked}
            onPress={() => void handleSave()}
          />
        </View>
      </View>
    </GroupedSection>
  );
}
