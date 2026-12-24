// adjust_economy (design.md §2.6): coins or XP for one member, never for the asker. The Undo gives back exactly what
// changed, which a cap can make less than what was asked for.
import { and, eq, gt } from "drizzle-orm";
import type { GuildMember } from "discord.js";
import { z } from "zod";
import { memberProfiles } from "@knox/db";
import { logMoney } from "../../../money-log.js";
import { getProfile, levelFromXp } from "../../../profiles.js";
import { addXp, grantMoney } from "../../../xp.js";
import { ToolRefusal } from "../../errors.js";
import { requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { resolveMember } from "../../resolve.js";
import type { AgentTool, JsonObject, Prepared, RiskClass, TargetRef, ToolContext, ToolOutcome } from "../../types.js";
import { RESTORES, legacy, moduleOffWarning, readUndo, rowTarget, warned } from "./shared.js";

const KINDS = ["wallet", "bank", "xp"] as const;
type EconomyKind = (typeof KINDS)[number];

/** as /eco: the most one step moves */
const MAX_AMOUNT = 10_000_000;
/** above these a card is needed */
const LOW_LIMIT: Record<EconomyKind, number> = { wallet: 100_000, bank: 100_000, xp: 50_000 };

type EconomyInput = { member: string; kind: EconomyKind; amount: number };
type EconomyPlan = { userId: string; kind: EconomyKind; amount: number };

const undoSchema = z.object({ userId: z.string(), kind: z.enum(KINDS), amount: z.number().int() }).strict();

const unit = (kind: EconomyKind, n: number) => (kind === "xp" ? "XP" : `coin${n === 1 ? "" : "s"}${kind === "bank" ? " (bank)" : ""}`);
const riskOf = (kind: EconomyKind, amount: number): RiskClass => (Math.abs(amount) > LOW_LIMIT[kind] ? "confirm" : "low");
const describe = (plan: EconomyPlan) => `${plan.amount > 0 ? "give" : "take"} ${Math.abs(plan.amount)} ${unit(plan.kind, Math.abs(plan.amount))} ${plan.amount > 0 ? "to" : "from"} <@${plan.userId}>`;

/** their balance, not the member: coins say nothing about a timeout or a role, whose Undo this must not block */
const balanceOf = (ctx: ToolContext, member: GuildMember): TargetRef => rowTarget(ctx, `economy:${member.id}`, `@${member.user.username}'s balance`);

async function balance(ctx: ToolContext, userId: string, kind: EconomyKind): Promise<number> {
  return (await getProfile(ctx.client.db, ctx.guild.id, userId))[kind];
}

/** moves it and returns what really changed: a cap can cut a gift short. `back` is an undo: XP that comes back is no level-up to announce or reward */
async function move(ctx: ToolContext, plan: EconomyPlan, back = false): Promise<number> {
  const before = await balance(ctx, plan.userId, plan.kind);
  const member = `<@${plan.userId}>`;
  if (plan.kind === "bank") {
    const after = await grantMoney(ctx.client.db, ctx.guild.id, plan.userId, plan.amount, true);
    await logMoney(ctx.guild, ctx.settings, `<@${ctx.member.id}> ${plan.amount > 0 ? "added" : "removed"} **${Math.abs(plan.amount)}** ${plan.amount > 0 ? "to" : "from"} ${member}'s bank through ZARU.`);
    return after - before;
  }
  if (plan.kind === "wallet") await legacy(ctx, plan.amount > 0 ? "give_coins" : "take_coins", { member, amount: Math.abs(plan.amount) });
  else if (back && plan.amount > 0) await addXp(ctx.client.db, ctx.guild.id, plan.userId, plan.amount, 0);
  else await legacy(ctx, "give_xp", { member, amount: plan.amount });
  const after = await balance(ctx, plan.userId, plan.kind);
  if (plan.kind === "xp" && plan.amount < 0) {
    // earned XP only ever raises the stored level; taken XP has to bring it down, as /level set does
    const level = levelFromXp(after);
    await ctx.client.db
      .update(memberProfiles)
      .set({ level })
      .where(and(eq(memberProfiles.guildId, ctx.guild.id), eq(memberProfiles.userId, plan.userId), gt(memberProfiles.level, level)));
  }
  return after - before;
}

async function reachable(ctx: ToolContext, userId: string): Promise<GuildMember> {
  const member = await resolveMember(ctx, `<@${userId}>`);
  requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
  return member;
}

export const adjustEconomy: AgentTool<EconomyInput, EconomyPlan> = {
  name: "adjust_economy",
  group: "zaru",
  description: "Give or take coins (wallet or bank) or XP for one member; a negative amount takes. Not for yourself.",
  inputSchema: toolSchema({
    member: p.str("The member: a mention, id or exact name"),
    kind: p.str("wallet (coins in hand), bank (coins in the bank) or xp", KINDS),
    amount: p.int("How much to give; negative to take. At most 10000000 either way, never 0"),
  }),
  input: z
    .object({
      member: z.string().max(200),
      kind: lowerEnum(KINDS),
      amount: z.number().int().min(-MAX_AMOUNT, "at most 10000000").max(MAX_AMOUNT, "at most 10000000").refine((n) => n !== 0, "say how much"),
    })
    .strict(),
  modes: ["agent"],
  minRank: "admin",
  askerPerms: ["ManageGuild"],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "affect",
  status: () => "Adjusting a balance",
  async prepare(input, ctx) {
    const member = await resolveMember(ctx, input.member);
    requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    const plan: EconomyPlan = { userId: member.id, kind: input.kind, amount: input.amount };
    if (input.amount < 0) {
      const has = await balance(ctx, member.id, input.kind);
      if (has < -input.amount) throw new ToolRefusal("invalid", `<@${member.id}> only has ${has} ${unit(input.kind, has)}.`);
    }
    return {
      input: plan,
      summary: describe(plan),
      risk: riskOf(input.kind, input.amount),
      targets: [balanceOf(ctx, member)],
      warnings: input.kind === "xp" ? moduleOffWarning(ctx, "levels") : [],
      effect: stepEffect({}),
    };
  },
  async execute({ input, warnings }, ctx) {
    const changed = await move(ctx, input);
    if (!changed) return { ok: false, summary: "nothing changed: their balance is already at the server's limit" };
    const now = await balance(ctx, input.userId, input.kind);
    const short = changed !== input.amount ? ` (the server's limit stopped it at ${Math.abs(changed)})` : "";
    return {
      ok: true,
      summary: warned(`${input.amount > 0 ? "gave" : "took"} ${Math.abs(changed)} ${unit(input.kind, Math.abs(changed))} ${input.amount > 0 ? "to" : "from"} <@${input.userId}>${short}; they have ${now} now`, warnings ?? []),
      data: { changed, now },
      sensitive: false,
      undo: {
        tool: "adjust_economy",
        data: { userId: input.userId, kind: input.kind, amount: -changed },
        summary: describe({ ...input, amount: -changed }),
        // a level's reward roles stay
        fidelity: input.kind === "xp" ? "partial" : "full",
      },
    };
  },
  /** the opposite amount: other coins earned or spent since are left alone, so later changes don't stand in the way */
  async prepareUndo(data, ctx): Promise<Prepared> {
    const back = readUndo(undoSchema, data);
    const member = await reachable(ctx, back.userId);
    let { amount } = back;
    const warnings: string[] = [];
    if (amount < 0) {
      const has = await balance(ctx, member.id, back.kind);
      if (has <= 0) throw new ToolRefusal("drift", `<@${member.id}> has already spent it.`);
      if (has < -amount) {
        warnings.push(`They have spent some of it: only ${has} is left to take back.`);
        amount = -has;
      }
    }
    const plan: EconomyPlan = { userId: member.id, kind: back.kind, amount };
    return { input: plan as JsonObject, summary: describe(plan), risk: riskOf(plan.kind, amount), targets: [balanceOf(ctx, member)], warnings, effect: RESTORES() };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const plan = prepared.input as EconomyPlan;
    const changed = await move(ctx, plan, true);
    return { ok: true, summary: `${changed < 0 ? "took back" : "gave back"} ${Math.abs(changed)} ${unit(plan.kind, Math.abs(changed))} ${changed < 0 ? "from" : "to"} <@${plan.userId}>`, sensitive: false };
  },
};
