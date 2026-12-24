import { proxyRestartPromptText } from "@t3tools/client-runtime/state/proxy-restart-prompts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProxyRestartPrompt, ProxyRestartPromptsSnapshot } from "@t3tools/contracts/server";
import { msg, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { useEnvironments } from "../../state/environments";
import { proxyRestartPrompts } from "../../state/proxyRestartPrompts";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { createApprovalPromptQueue } from "./connectDeviceApproval";

interface QueuedProxyRestartPrompt {
  /** The shared queue keys prompts by this name; a proxy prompt is keyed by its own id. */
  readonly pairingLinkId: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly resolve: MessageResolver;
  readonly prompt: ProxyRestartPrompt;
  readonly respond: (restart: boolean) => Promise<"answered" | "gone" | "failed">;
}

const watchedEnvironments = new Set<EnvironmentId>();

// One queue for every host: a second Android alert would replace an unanswered first one.
const restartPrompts = createApprovalPromptQueue<QueuedProxyRestartPrompt>((prompt, answer) => {
  const m = prompt.resolve;
  const { title, message } = proxyRestartPromptText(
    {
      environmentLabel: prompt.environmentLabel,
      threadCount: prompt.prompt.threadIds.length,
    },
    m,
  );
  const respond = (restart: boolean) => () =>
    void prompt.respond(restart).then((outcome) => {
      // A host that went away cannot be asked again; let the next prompt show.
      if (outcome === "answered" || !watchedEnvironments.has(prompt.environmentId)) {
        answer("done");
        return;
      }
      if (outcome === "failed") {
        answer("retry");
        return;
      }
      Dialog.alert(
        m(msg("Already ended")),
        m(msg("That agent session had already ended, so nothing was restarted.")),
        [{ text: m(msg("OK")), onPress: () => answer("done") }],
        { onDismiss: () => answer("done") },
      );
    });
  Dialog.alert(
    title,
    message,
    [
      { text: m(msg("Keep running")), onPress: respond(false) },
      { text: m(msg("Restart now")), style: "destructive", onPress: respond(true) },
    ],
    // Another dialog took the screen; ask again on the next update.
    { cancelable: false, onDismiss: () => answer("later") },
  );
});

/**
 * Asks whether to restart agent sessions that still use the previous proxy after it changed, on
 * the hosts this phone can operate.
 */
export function ProxyRestartPromptCoordinator() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== undefined,
  );
  const operable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  return (
    <>
      {connected
        .filter((environment) => operable.has(environment.environmentId))
        .map((environment) => (
          <EnvironmentPromptWatcher
            key={environment.environmentId}
            environmentId={environment.environmentId}
            environmentLabel={environment.label}
          />
        ))}
    </>
  );
}

function EnvironmentPromptWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const resolve = useMessages();
  const prompts = useEnvironmentQuery(
    proxyRestartPrompts.prompts({ environmentId: props.environmentId, input: {} }),
  );
  const answer = useAtomCommand(proxyRestartPrompts.answer, { reportFailure: false });

  const offerPrompts = useEffectEvent((snapshot: ProxyRestartPromptsSnapshot) => {
    const live = new Set(snapshot.prompts.map((prompt) => prompt.promptId));
    restartPrompts.drop(
      (queued) => queued.environmentId === props.environmentId && !live.has(queued.prompt.promptId),
    );
    restartPrompts.offer(
      snapshot.prompts.map((prompt) => ({
        resolve,
        pairingLinkId: prompt.promptId,
        environmentId: props.environmentId,
        environmentLabel: props.environmentLabel,
        prompt,
        respond: (restart: boolean) =>
          answer({
            environmentId: props.environmentId,
            input: { promptId: prompt.promptId, restart },
          }).then((result) =>
            result._tag !== "Success" ? "failed" : result.value.answered ? "answered" : "gone",
          ),
      })),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers this host with the module-level prompt queue and drops its prompts when it goes away
  useEffect(() => {
    const environmentId = props.environmentId;
    watchedEnvironments.add(environmentId);
    return () => {
      watchedEnvironments.delete(environmentId);
      restartPrompts.drop((queued) => queued.environmentId === environmentId);
    };
  }, [props.environmentId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a prompt on the snapshot opens a native alert
  useEffect(() => {
    if (prompts.data !== null) offerPrompts(prompts.data);
  }, [prompts.data]);

  return null;
}
