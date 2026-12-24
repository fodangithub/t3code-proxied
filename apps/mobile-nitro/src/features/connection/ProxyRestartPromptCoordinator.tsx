import { useAtomValue } from "@effect/atom-react";
import { proxyRestartPromptText } from "@t3tools/client-runtime/state/proxy-restart-prompts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProxyRestartPrompt, ProxyRestartPromptsSnapshot } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useEffect, useRef } from "react";

import { m } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { proxyRestartPrompts } from "../../state/proxyRestartPrompts.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { showAlert } from "../../ui/uikit.ts";
import { createApprovalPromptQueue } from "./connectDeviceApproval.ts";

interface QueuedProxyRestartPrompt {
  /** The shared queue keys prompts by this name; a proxy prompt is keyed by its own id. */
  readonly pairingLinkId: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly prompt: ProxyRestartPrompt;
  readonly respond: (restart: boolean) => Promise<"answered" | "gone" | "failed">;
}

const watchedEnvironments = new Set<EnvironmentId>();

const restartPrompts = createApprovalPromptQueue<QueuedProxyRestartPrompt>((prompt, answer) => {
  void (async () => {
    const { title, message } = proxyRestartPromptText(
      {
        environmentLabel: prompt.environmentLabel,
        threadCount: prompt.prompt.threadIds.length,
      },
      m,
    );
    const choice = await showAlert(title, message, [
      { title: m(msg("Keep running")), style: "cancel" },
      { title: m(msg("Restart now")), style: "destructive" },
    ]);
    if (choice !== 0 && choice !== 1) {
      answer("later");
      return;
    }
    const outcome = await prompt.respond(choice === 1);
    if (outcome === "answered" || !watchedEnvironments.has(prompt.environmentId)) {
      answer("done");
      return;
    }
    if (outcome === "failed") {
      answer("retry");
      return;
    }
    await showAlert(
      m(msg("Already ended")),
      m(msg("That agent session had already ended, so nothing was restarted.")),
      [{ title: m(msg("OK")), style: "default" }],
    );
    answer("done");
  })();
});

/**
 * apps/mobile's ProxyRestartPromptCoordinator: asks whether to restart agent sessions that still
 * use the previous proxy after it changed, on the hosts this phone can operate.
 */
export function ProxyRestartPromptCoordinator() {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const connected = [...presentations.entries()].flatMap(([environmentId, presentation]) =>
    presentation.connection.phase === "connected" && presentation.serverConfig != null
      ? [{ environmentId, label: presentation.entry.target.label }]
      : [],
  );
  return (
    <>
      {connected.map((environment) => (
        <ManagedHostWatcher
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
        />
      ))}
    </>
  );
}

function ManagedHostWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const operable = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  if (!operable) return null;
  return (
    <EnvironmentPromptWatcher
      environmentId={props.environmentId}
      environmentLabel={props.environmentLabel}
    />
  );
}

function EnvironmentPromptWatcher(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const result = useAtomValue(
    proxyRestartPrompts.prompts({ environmentId: props.environmentId, input: {} }),
  );
  const snapshot: ProxyRestartPromptsSnapshot | null = AsyncResult.getOrElse(result, () => null);
  const latestRef = useRef({
    environmentId: props.environmentId,
    environmentLabel: props.environmentLabel,
  });
  useEffect(() => {
    latestRef.current = {
      environmentId: props.environmentId,
      environmentLabel: props.environmentLabel,
    };
  }, [props.environmentId, props.environmentLabel]);

  useEffect(() => {
    const environmentId = props.environmentId;
    watchedEnvironments.add(environmentId);
    return () => {
      watchedEnvironments.delete(environmentId);
      restartPrompts.drop((queued) => queued.environmentId === environmentId);
    };
  }, [props.environmentId]);

  useEffect(() => {
    if (snapshot === null) return;
    const { environmentId, environmentLabel } = latestRef.current;
    const live = new Set(snapshot.prompts.map((prompt) => prompt.promptId));
    restartPrompts.drop(
      (queued) => queued.environmentId === environmentId && !live.has(queued.prompt.promptId),
    );
    restartPrompts.offer(
      snapshot.prompts.map((prompt) => ({
        pairingLinkId: prompt.promptId,
        environmentId,
        environmentLabel,
        prompt,
        respond: (restart: boolean) =>
          runAtomCommand(
            appAtomRegistry,
            proxyRestartPrompts.answer,
            { environmentId, input: { promptId: prompt.promptId, restart } },
            { reportFailure: false },
          ).then((command) =>
            command._tag !== "Success" ? "failed" : command.value.answered ? "answered" : "gone",
          ),
      })),
    );
  }, [snapshot]);

  return null;
}
