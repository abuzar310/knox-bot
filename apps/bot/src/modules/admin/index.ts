import type { KnoxBoundEvent, KnoxModule } from "../../types.js";
import { agentFlag } from "../../lib/agent/flags.js";
import { aiCommand } from "./commands/ai.js";
import { askCommand } from "./commands/ask.js";
import { safetyCommand } from "./commands/safety.js";
import { setRankRoleCommand } from "./commands/set-rank-role.js";
import { zaruCommand } from "./commands/zaru.js";
import { agentContinueEvent } from "./events/agent-continue.js";
import { assistantEvent } from "./events/assistant.js";

/** AI_AGENT=off: no /ask and /ai, and replies to ZARU are ordinary messages, as before */
const withAi = agentFlag() !== "off";

const module: KnoxModule = {
  id: "admin",
  name: "Admin",
  description: "Staff ranks, and the ZARU assistant that takes instructions in plain words",
  defaultEnabled: true,
  commands: [setRankRoleCommand, safetyCommand, zaruCommand, ...(withAi ? [askCommand, aiCommand] : [])],
  events: [assistantEvent, ...(withAi ? [agentContinueEvent] : [])] as KnoxBoundEvent[],
};

export default module;
