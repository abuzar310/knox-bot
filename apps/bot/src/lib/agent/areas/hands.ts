// Hands: more of what staff can have done.
import { EDIT_EVENT_TOOLS } from "../tools/content/edit-event.js";
import { BULK_TOOLS } from "../tools/members/bulk.js";
import { CASE_TOOLS } from "../tools/members/case.js";
import { DM_TOOLS } from "../tools/members/dm.js";
import { EDIT_THREAD_TOOLS } from "../tools/members/edit-thread.js";
import { VOICE_MOVE_TOOLS } from "../tools/members/voice-move-all.js";
import type { AgentArea } from "./types.js";

export const hands: AgentArea = { name: "hands", tools: [...BULK_TOOLS, ...DM_TOOLS, ...VOICE_MOVE_TOOLS, ...CASE_TOOLS, ...EDIT_THREAD_TOOLS, ...EDIT_EVENT_TOOLS] };
