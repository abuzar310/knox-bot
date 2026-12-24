// The two system prompts of ZARU's AI (design.md Appendix A): one for staff, one for everyone else. They are frozen
// strings: no dates, no names of a server, nothing that differs between two turns. That keeps them cached (§1.11), and
// everything about this turn is in <zaru_context> instead. The words are in prompts/: staff.ts, members.ts, and
// shared.ts for what both say.
import type Anthropic from "@anthropic-ai/sdk";
import type { AgentMode } from "../types.js";
import { SYSTEM_ANSWER } from "./prompts/members.js";
import { SYSTEM_AGENT } from "./prompts/staff.js";

const PROMPTS: Record<AgentMode, Anthropic.Beta.BetaTextBlockParam> = {
  agent: { type: "text", text: SYSTEM_AGENT, cache_control: { type: "ephemeral" } },
  answer: { type: "text", text: SYSTEM_ANSWER, cache_control: { type: "ephemeral" } },
};
for (const block of Object.values(PROMPTS)) Object.freeze(block);

/** system[0] only: frozen per mode */
export function systemFor(mode: AgentMode): Anthropic.Beta.BetaTextBlockParam {
  return PROMPTS[mode];
}
