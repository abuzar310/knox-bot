// invite (design.md §2.5): an invite to a channel the asker could invite to by hand, at most 7 days and 100 uses.
import { z } from "zod";
import { ToolRefusal } from "../../errors.js";
import { requireChannelPerms } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { discordCode, resolveChannel } from "../../resolve.js";
import type { AgentTool, JsonObject, Prepared, ToolOutcome } from "../../types.js";
import { RESTORES, boundChannel, createdIdOf, legacy, placeTarget, plural, readUndo } from "./shared.js";

type InviteInput = { channel: string; max_age_minutes: number; max_uses: number };
type InvitePlan = { channelId: string; minutes: number; uses: number };

const undoSchema = z.object({ code: z.string().regex(/^[A-Za-z0-9-]{2,40}$/), channelId: z.string() }).strict();

export const invite: AgentTool<InviteInput, InvitePlan> = {
  name: "invite",
  group: "invites",
  description: "Create an invite to a channel: expiry in minutes (0 = never, up to 7 days) and max uses (0 = unlimited, up to 100).",
  inputSchema: toolSchema({
    channel: p.str("The channel it leads to: a mention, id or name, or here for this channel"),
    max_age_minutes: p.int("Minutes until it expires: 1 to 10080 (7 days), or 0 for never. 1440 (a day) if the asker gave no limit"),
    max_uses: p.int("How many people may use it: 1 to 100, or 0 for unlimited"),
  }),
  input: z
    .object({
      channel: z.string().max(200),
      max_age_minutes: z.number().int().min(0).max(10_080, "at most 10080 minutes (7 days)"),
      max_uses: z.number().int().min(0).max(100, "at most 100 uses"),
    })
    .strict(),
  modes: ["agent"],
  minRank: "mod",
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "none",
  status: () => "Creating an invite",
  async prepare(input, ctx) {
    const channel = await resolveChannel(ctx, input.channel, { kinds: ["text", "announcement", "voice", "stage", "forum", "media"] });
    await requireChannelPerms(ctx, channel, ["CreateInstantInvite"]);
    const age = input.max_age_minutes ? `for ${input.max_age_minutes} min` : "that never expires";
    return {
      input: { channelId: channel.id, minutes: input.max_age_minutes, uses: input.max_uses },
      summary: `create an invite to <#${channel.id}> ${age}, ${input.max_uses ? plural(input.max_uses, "use") : "unlimited uses"}`,
      risk: "low",
      targets: [placeTarget("invite", channel)],
      effect: stepEffect({}),
    };
  },
  async execute({ input }, ctx) {
    const done = await legacy(ctx, "create_invite", { channel: `<#${input.channelId}>`, minutes: input.minutes, amount: input.uses });
    const code = createdIdOf(done.created, "invite");
    if (!code) return { ok: false, summary: "Discord didn't return the invite" };
    const url = `https://discord.gg/${code}`;
    const age = input.minutes ? `expires in ${input.minutes} min` : "never expires";
    return {
      ok: true,
      summary: `created an invite to <#${input.channelId}>: ${url} (${age}${input.uses ? `, ${plural(input.uses, "use")}` : ""})`,
      data: { link: url },
      sensitive: false,
      sourceChannelIds: [input.channelId],
      created: [{ kind: "invite", name: `invite-${code}`, id: code }],
      undo: { tool: "invite", data: { code, channelId: input.channelId }, summary: "delete that invite", fidelity: "full" },
    };
  },
  async prepareUndo(data, ctx): Promise<Prepared> {
    const { code, channelId } = readUndo(undoSchema, data);
    const channel = await boundChannel(ctx, channelId);
    // Discord asks for Manage Channels in the channel, or Manage Server, to delete an invite
    const manages = (who: typeof ctx.me) => who.permissions.has("ManageGuild") || !!channel.permissionsFor(who)?.has("ManageChannels");
    if (!manages(ctx.me)) throw new ToolRefusal("bot_permission", `ZARU is missing Manage Channels in <#${channelId}>, which deleting an invite needs.`);
    let found;
    try {
      // by its code, which needs no permission; the server's whole list would need Manage Server
      found = await ctx.client.fetchInvite(code);
    } catch (err) {
      if (discordCode(err) === 10006) throw new ToolRefusal("drift", "That invite is already gone.");
      throw new ToolRefusal("not_found", "I couldn't check that invite right now; try again in a moment.");
    }
    if (found.guild?.id !== ctx.guild.id || found.inviterId !== ctx.me.id) throw new ToolRefusal("drift", "That invite isn't ZARU's.");
    return {
      input: { code, channelId } as JsonObject,
      summary: `delete an invite to <#${channelId}>`,
      risk: "low",
      targets: [{ kind: "invite", id: code, label: `invite to #${channel.name}`.slice(0, 60), channelId }],
      effect: RESTORES(),
    };
  },
  async undo(prepared, ctx): Promise<ToolOutcome> {
    const { code, channelId } = prepared.input as { code: string; channelId: string };
    await ctx.guild.invites.delete(code, ctx.auditReason);
    return { ok: true, summary: `deleted the invite to <#${channelId}>`, sensitive: false, sourceChannelIds: [channelId] };
  },
};
