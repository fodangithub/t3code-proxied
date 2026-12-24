import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { proxyRestartPromptText } from "@t3tools/client-runtime/state/proxy-restart-prompts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProxyRestartPrompt } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useMessages } from "gt-react";
import { useState } from "react";

import { environmentAtomList, environmentIdsKey } from "../state/environmentAtomList";
import { useEnvironments } from "../state/environments";
import { proxyRestartPrompts } from "../state/proxyRestartPrompts";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

const promptsAtom = environmentAtomList("web-proxy-restart-prompts", (environmentId) =>
  proxyRestartPrompts.prompts({ environmentId, input: {} }),
);

interface PendingPrompt {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly prompt: ProxyRestartPrompt;
}

/**
 * Asks whether to restart an agent session that still uses the previous proxy and cannot pick up
 * the change itself. Closing the question keeps the session running and ends the question.
 */
export function ProxyRestartPromptDialogHost() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const connected = environments.flatMap((environment) =>
    environment.connection.phase === "connected" && environment.serverConfig
      ? [{ environmentId: environment.environmentId, label: environment.label }]
      : [],
  );
  const operable = useEnvironmentsWithScope(connected, AuthOrchestrationOperateScope);
  const hosts = connected.filter((host) => operable.has(host.environmentId));
  const snapshots = useAtomValue(
    promptsAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );
  const answer = useAtomCommand(proxyRestartPrompts.answer, { reportFailure: false });
  const [answering, setAnswering] = useState<string | null>(null);

  const pending = hosts.flatMap((host, index) => {
    const snapshot = AsyncResult.getOrElse(snapshots[index]!, () => null);
    return (snapshot?.prompts ?? []).map((prompt) => ({
      environmentId: host.environmentId,
      environmentLabel: host.label,
      prompt,
    }));
  });
  // Oldest first, so the session that has waited longest is the one on screen.
  const current = [...pending].sort((left, right) =>
    left.prompt.requestedAt.localeCompare(right.prompt.requestedAt),
  )[0];
  const open = current !== undefined;
  const busy = current !== undefined && answering === current.prompt.promptId;
  const text =
    current === undefined
      ? null
      : proxyRestartPromptText(
          {
            environmentLabel: current.environmentLabel,
            threadCount: current.prompt.threadIds.length,
          },
          m,
        );

  const respond = async (target: PendingPrompt, restart: boolean) => {
    const { promptId } = target.prompt;
    if (answering === promptId) return;
    setAnswering(promptId);
    const result = await answer({
      environmentId: target.environmentId,
      input: { promptId, restart },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Could not answer the restart question")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    }
    setAnswering((pendingId) => (pendingId === promptId ? null : pendingId));
  };
  const keepRunning = () => {
    if (current) void respond(current, false);
  };

  return (
    <DialogWindow open={open} onWindowClosed={keepRunning}>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) keepRunning();
        }}
      >
        <AlertDialogPopup className="max-w-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>{text?.title}</AlertDialogTitle>
            <AlertDialogDescription>{text?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          {/* New buttons for each prompt: a press begun on one cannot answer the next. */}
          <AlertDialogFooter key={current?.prompt.promptId}>
            <AlertDialogClose render={<Button variant="outline" disabled={busy} />}>
              {m(msg("Keep running"))}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (current) void respond(current, true);
              }}
            >
              {m(msg("Restart now"))}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </DialogWindow>
  );
}
