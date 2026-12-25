// Every tool ZARU's AI has, for the registry (init.ts) and the eval script. Who gets which of them, and in what kind
// of turn, is on the tools themselves.
import { areaTools } from "../areas/index.js";
import type { AnyAgentTool } from "../types.js";
import { UNDO_TOOLS } from "../ui/undo-tools.js";
import { CONTENT_TOOLS } from "./content/index.js";
import { MEMBER_TOOLS } from "./members/index.js";
import { READ_TOOLS } from "./read/index.js";

export const AGENT_TOOLS: readonly AnyAgentTool[] = [...READ_TOOLS, ...MEMBER_TOOLS, ...CONTENT_TOOLS, ...UNDO_TOOLS, ...areaTools];
