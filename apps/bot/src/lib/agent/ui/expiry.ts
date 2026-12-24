// Cards nobody pressed in time (design.md §1.9). The database clock decides which are over; their messages say
// "Expired. Ask again." and lose their buttons. Called on the bot's 30-second tick.
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { postAuditLog } from "../audit.js";
import { agentRuntime } from "../runtime.js";
import type { PlanRecord } from "../types.js";
import { cardColor, closedCard, editMessage, findMessage, isPersonal, safeLine, withPlanCard } from "./cards.js";

const logsExpired = (): boolean => /^(on|1|true|yes)$/i.test(process.env.AI_LOG_EXPIRED?.trim() ?? "");

async function closeCard(client: KnoxClient, plan: PlanRecord): Promise<void> {
  const guild = client.guilds.cache.get(plan.guildId);
  if (!guild) return;
  const message = await findMessage(guild, plan.cardChannelId, plan.cardMessageId);
  if (message) {
    const card = closedCard(plan.id, "Expired. Ask again.", await cardColor(client, guild.id));
    await editMessage(message, (now) => withPlanCard(now, plan.id, card));
  }
  const steps = plan.steps.filter((step) => !isPersonal(step.tool));
  if (!logsExpired() || !steps.length) return;
  const { settings } = await client.guildConfig.get(guild.id);
  await postAuditLog(guild, settings, { title: "card expired", askerId: plan.requesterId, planId: plan.id, turnId: plan.turnId, lines: [`⏳ nobody approved: ${steps.map((step) => safeLine(step.prepared.summary)).join("; ")}`] });
}

/** expires due plans and edits their cards; the number of plans that expired */
export async function sweepExpiredPlans(client: KnoxClient): Promise<number> {
  const runtime = agentRuntime();
  if (!runtime) return 0;
  const plans = await runtime.store.plans.expireDue();
  for (const plan of plans) {
    await closeCard(client, plan).catch((err: unknown) => logger.warn({ err, planId: plan.id }, "could not close an expired AI card"));
  }
  return plans.length;
}
