import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createProxyRestartPromptEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Every pending prompt on the environment; one leaves when it is answered or its session ends. */
    prompts: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:proxy-restart-prompts",
      tag: WS_METHODS.subscribeProxyRestartPrompts,
    }),
    answer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:proxy-restart-prompt:answer",
      tag: WS_METHODS.providerAnswerProxyRestartPrompt,
    }),
  };
}

/** The question to ask, from the fields the server sends; the server authors no display text. */
export function proxyRestartPromptText(
  input: { readonly environmentLabel: string; readonly threadCount: number },
  resolve: M = mSource,
) {
  return {
    title: resolve(msg("Restart this agent session?")),
    message: resolve(
      msg`The proxy settings on ${{ environment: input.environmentLabel }} changed, and a running agent session still uses the previous proxy. It cannot pick up the change on its own. Restarting it ends the session, so what it holds in memory is lost. ${plural(
        { count: input.threadCount },
        {
          one: part`${{ count: input.threadCount }} thread uses it.`,
          other: part`${{ count: input.threadCount }} threads use it.`,
        },
      )}`,
    ),
  };
}
