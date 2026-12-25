// The area "cards" (wave 2): changing a card that still waits, by [Change...], by words or by a reply, and the texts of
// posts ZARU made. The buttons and the form load what they do only when they are pressed.
import { changeCard } from "../change-card.js";
import { editMessage } from "../tools/content/message-edit.js";
import type { AgentArea } from "./types.js";

export const cards: AgentArea = {
  name: "cards",
  tools: [changeCard, editMessage],
  presses: {
    edit: { run: async (press, [planId], client) => (await import("../ui/plan-edit.js")).openEditForm(press, planId ?? "", client) },
    em: { run: async (press, [planId], client) => (await import("../ui/plan-edit.js")).sendEditForm(press, planId ?? "", client) },
  },
};
