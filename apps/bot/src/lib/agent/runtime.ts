// The agent's registry and store, set once at start-up by wiring (design.md §1.7, §4.6). Until then, or when the
// agent is off or failed to start, agentRuntime() is null and every entry point takes the legacy path. This file
// imports nothing but types, so entry points and anti-nuke can read it without loading the agent.
import type { AgentRuntime } from "./types.js";

let runtime: AgentRuntime | null = null;

export function setAgentRuntime(rt: AgentRuntime): void {
  runtime = rt;
}

/** null until wiring has set it (agent off, or start-up failed): entry points then use the legacy path */
export function agentRuntime(): AgentRuntime | null {
  return runtime;
}

/** tests only: back to "never started" */
export function clearAgentRuntimeForTests(): void {
  runtime = null;
}
