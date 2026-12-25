// Control: what the AI may do in a server, what it costs, and what each member decides for themselves. The rules that
// forbid something stand in the core (entry.ts, turn.ts, gate.ts); this file gives reach.ts its answers, keeps the
// settings in memory fresh, and tells the model what differs from the defaults.
import { modeAllows } from "@knox/config";
import type { AgentArea } from "./types.js";

const cache = () => import("../governance/policy-cache.js");
const money = () => import("../../ai-money.js");
/** the shutdown gets no client of its own */
let flush: (() => Promise<unknown>) | null = null;

export const control: AgentArea = {
  name: "control",
  async reach(client) {
    const [{ forgetGovernance }, { isAiFree, mayAsk }, { aiHidden }] = await Promise.all([cache(), import("../governance/allowed.js"), import("../../ai-prefs.js")]);
    client.guildConfig.onInvalidate?.((guildId) => forgetGovernance(client, guildId));
    return {
      aiAllowed: mayAsk,
      aiStaysOut: isAiFree,
      hiddenAuthors: async (guild, mode) => (mode === "agent" ? new Set<string>() : aiHidden(client.db, guild.id)),
    };
  },
  async init(client) {
    const { flushAiMoney, startAiMoney } = await money();
    startAiMoney();
    flush = () => flushAiMoney(client.db);
  },
  async flush() {
    await flush?.();
  },
  presses: {
    pol: { run: async (press, rest, client) => (await import("../governance/panel.js")).pressPolicy(press, rest, client) },
  },
  async header({ guild, asker }) {
    const { peekPolicy } = await cache();
    const policy = peekPolicy(guild);
    if (!policy || !["mod", "admin", "owner"].includes(asker.rank) || modeAllows(policy.mode, "staffActions")) return [];
    return ["this server switched ZARU's actions off (/ai mode): asked to change something on the server, say so; questions are fine"];
  },
  jobs: [
    { name: "AI settings of the servers", every: "tick", wait: true, run: async (client) => (await import("../governance/access.js")).lookAgain(client) },
    { name: "AI usage", every: "tick", wait: true, run: async (client) => void (await (await money()).flushAiMoney(client.db)) },
  ],
};
