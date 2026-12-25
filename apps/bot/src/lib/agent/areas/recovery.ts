// Recovery (wave 2): the Undo of a delete, archiving in place of deleting, the daily copies of a server, and bringing
// back what is gone.
import { setRecoveryStore } from "../recovery/store.js";
import { RECOVERY_TOOLS } from "../tools/recovery/index.js";
import type { AgentArea } from "./types.js";

const buttons = () => import("../ui/pressed.js");
const database = () => import("../recovery/store-db.js");
const times = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export const recovery: AgentArea = {
  name: "recovery",
  tools: RECOVERY_TOOLS,
  presses: {
    arch: { run: async (press, [plan = ""], client) => (await buttons()).archiveInstead(press, plan, client) },
    bk: { run: async (press, [backup = ""], client) => (await buttons()).openRestoreCard(press, Number(backup), client) },
    names: { run: async (press, [plan = ""], client) => (await buttons()).showNames(press, plan, client) },
  },
  async init(client) {
    setRecoveryStore((await database()).createRecoveryStore(client.db));
  },
  // reading a big server takes a while, and nothing else waits for it
  jobs: [{ name: "daily backups", every: "day", wait: false, run: async (client) => (await import("../recovery/jobs.js")).dailyBackups(client) }],
  personal: {
    async lines(db, guildId, userId) {
      const { backups, records, blocks } = await (await database()).countMember(db, guildId, userId);
      return [
        ...(backups ? [`which roles you had, and channels opened or closed for you, in ${times(backups, "backup")} of this server: up to 90 days. The box for questions and answers deletes it; the next daily backup lists the roles you have then`] : []),
        ...(records ? [`the same in ${times(records, "record")} of deleted channels and roles: up to 90 days`] : []),
        ...(blocks ? [`what stays when you delete your data: ${times(blocks, "block")} against you in channels, inside those backups and records, so that nobody gets back into a channel that way`] : []),
      ];
    },
    async forget(tx, guildId, userId) {
      return (await database()).forgetMember(tx, guildId, userId);
    },
  },
};
