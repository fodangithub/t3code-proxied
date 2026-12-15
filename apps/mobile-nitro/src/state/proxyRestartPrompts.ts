import { createProxyRestartPromptEnvironmentAtoms } from "@t3tools/client-runtime/state/proxy-restart-prompts";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const proxyRestartPrompts = createProxyRestartPromptEnvironmentAtoms(connectionAtomRuntime);
