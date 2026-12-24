// The dashboard: what the website asks the running bot. It puts a request into the database; web/worker.ts checks the
// person live and answers. With AI_AGENT=off nothing here runs, and the website says that ZARU isn't connected.
import type { WebWorker } from "../web/worker.js";
import type { AgentArea } from "./types.js";

let worker: WebWorker | null = null;

export const web: AgentArea = {
  name: "web",
  async start(client) {
    const { createWebWorker } = await import("../web/worker.js");
    worker?.stop();
    const fresh = (worker = createWebWorker(client));
    try {
      await fresh.start();
    } catch (err) {
      // one that can't listen at all isn't ticked either
      fresh.stop();
      if (worker === fresh) worker = null;
      throw err;
    }
  },
  async stop() {
    worker?.stop();
  },
  async flush() {
    await worker?.drain();
  },
  jobs: [{ name: "dashboard requests", every: "tick", wait: true, run: async () => worker?.tick() }],
  personal: {
    async lines(db, guildId, userId) {
      const { countWebRequests } = await import("@knox/db");
      const count = await countWebRequests(db, guildId, userId);
      return count ? [`AI page on the dashboard: opened ${count === 1 ? "once" : `${count} times`} in the last day`] : [];
    },
    async forget(tx, guildId, userId) {
      const [{ aiWebRequests }, { and, eq }] = await Promise.all([import("@knox/db"), import("drizzle-orm")]);
      const rows = await tx.delete(aiWebRequests).where(and(eq(aiWebRequests.guildId, guildId), eq(aiWebRequests.userId, userId))).returning({ id: aiWebRequests.id });
      return { ai_web_requests: rows.length };
    },
  },
};
