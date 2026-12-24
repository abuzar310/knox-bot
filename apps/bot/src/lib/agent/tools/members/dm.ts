// dm_member (design-wave2.md §7.5): a private message from the server's staff to one member, sent only because staff
// asked for it in this request. The member reads which server it is from, never who asked; ZARU's log keeps that. The
// limits count from the ledger, so a restart changes nothing.
import { EmbedBuilder, Routes, type GuildBasedChannel } from "discord.js";
import { z } from "zod";
import { DM_NOT_DELIVERED } from "../../../../modules/moderation/lib/modlog.js";
import { modmailAccepts } from "../../../../modules/community/lib/modmail.js";
import { postLog, streamChannelId } from "../../../log-target.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { guildAiPolicy } from "../../flags.js";
import { checkPostText, commandFamily, nonStaffCanView, requireMemberTarget } from "../../gate.js";
import { linkAllowlist } from "../../output.js";
import { stepEffect } from "../../policy.js";
import { p, toolSchema } from "../../registry.js";
import { discordCode, resolveMember, targetOf } from "../../resolve.js";
import { cleanText } from "../../sanitize.js";
import { DM_TOOL } from "../../ui/cards.js";
import type { ActionRow, AgentTool, CreatedRegistry, JsonValue, ToolContext } from "../../types.js";
import { MEMBER_REF, MODES, plural, rowsOf, undoData } from "./shared.js";

/** what every tool says when the member's DMs are closed: no other way of telling them is tried */
export const DMS_CLOSED = "their DMs are closed, so they didn't get it; write to them here";

const TEXT_MAX = 1_500;
/** for everyone, the server owner too: Discord limits how many people a bot writes to, not who asked for it */
const PER_ASKER = { dms: 3, minutes: 10 } as const;
const PER_MEMBER_HOURS = 1;
const ROWS_MAX = 500;
const MINUTE_MS = 60_000;

// ───────────────────────────────────────────────────────────── links

/** [text](address) in any form Discord might make a link of */
const MASKED = /\]\\?\(\s*<?\s*\\?[a-z][a-z0-9+.-]*\\?:/i;
/** an address with a scheme, and one people copy all the same: www.…, or a domain with a path */
const LINK = /[a-z][a-z0-9+.-]*:\/\/[^\s<>]*|(?<![\w@./-])(?:www\.[^\s<>]+|(?:[a-z0-9-]+\.)+[a-z]{2,24}\/[^\s<>]+)/gi;
const INVITE_PATH = /^\/(?:invite\/)?([\w-]{2,})\/?$/i;
const TRAILING = /[.,;:!?)\]}"'*_~|]+$/;

/** every link in the text, also one that only shows once invisible characters are gone */
const linksIn = (text: string): string[] => [...new Set([text, cleanText(text, Infinity)].flatMap((said) => (said.match(LINK) ?? []).map((link) => link.replace(TRAILING, ""))))];

async function leadsHere(ctx: ToolContext, link: string): Promise<boolean> {
  const [, host = "", path = "/"] = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,24})(\/[^\s]*)?$/i.exec(link) ?? [];
  const site = host.toLowerCase().replace(/^(?:www|ptb|canary)\./, "");
  if (!site) return false;
  if (linkAllowlist().some((allowed) => site === allowed || site.endsWith(`.${allowed}`))) return true;
  const discord = site === "discord.com" || site === "discordapp.com";
  if (discord && new RegExp(`^/(?:channels|events)/${ctx.guild.id}(?:/\\d+){0,2}/?$`).test(path)) return true;
  const code = site === "discord.gg" || (discord && /^\/invite\//i.test(path)) ? INVITE_PATH.exec(path)?.[1] : undefined;
  if (!code) return false;
  try {
    return (await ctx.client.fetchInvite(code)).guild?.id === ctx.guild.id;
  } catch (err) {
    if (discordCode(err) === 10006) return false;
    throw new ToolRefusal("not_found", "I couldn't check where that invite leads right now; try again in a moment.");
  }
}

/** the links of a DM's text: only to this server, its own invites, or a site the owner allows (AI_LINK_ALLOWLIST) */
async function checkLinks(ctx: ToolContext, text: string): Promise<string[]> {
  if (MASKED.test(text) || MASKED.test(cleanText(text, Infinity))) throw new ToolRefusal("blocked_text", "That text hides a link behind other words. Write the link out, so the member sees where it leads.");
  const links = linksIn(text);
  for (const link of links) {
    if (!(await leadsHere(ctx, link))) throw new ToolRefusal("blocked_text", "A DM from the staff may only link to this server's channels and messages, or to its own invites. Leave that link out.");
  }
  return links;
}

// ───────────────────────────────────────────────────────────── limits

/** a DM that was sent, or may have been; one that was undone still counts */
const isSent = (row: ActionRow): boolean => row.tool === DM_TOOL && (row.status === "done" || row.status === "running");

/** `waiting`: whom the other DMs of this request are for that weren't sent yet */
async function requireRoom(ctx: ToolContext, memberId: string, waiting: readonly string[]): Promise<void> {
  let rows: ActionRow[];
  try {
    rows = await ctx.store.actions.recent(ctx.guild.id, { sinceHours: PER_MEMBER_HOURS, limit: ROWS_MAX });
  } catch (err) {
    ctx.log.warn({ err }, "could not count the DMs of the last hour");
    throw new ToolRefusal("limit", "I can't check how many DMs went out right now, so I won't send one; try again in a minute.");
  }
  // a longer list than that could hide some
  if (rows.length >= ROWS_MAX) throw new ToolRefusal("limit", "So much was done here in the last hour that I can't count the DMs, so I won't send one now.");
  const sent = rows.filter(isSent);
  if (sent.some((row) => row.targetIds.includes(memberId))) throw new ToolRefusal("limit", `<@${memberId}> already got a message from the staff in the last hour. Write to them in a channel, or try again later.`);
  if (waiting.includes(memberId)) throw new ToolRefusal("limit", `This request already has a message for <@${memberId}>, and one an hour is the most. Put all of it in one text.`);
  const since = Date.now() - PER_ASKER.minutes * MINUTE_MS;
  const mine = sent.filter((row) => row.requesterId === ctx.member.id && row.createdAt.getTime() > since);
  const dms = mine.length + waiting.length;
  if (dms >= PER_ASKER.dms) throw new ToolRefusal("limit", `That's ${plural(dms, "DM")} in ${PER_ASKER.minutes} minutes, the most one person may send through me. Use a channel for more.`);
}

type Dm = { member: string; text: string };
/** the DMs of one request or card in order, by member and text, so that preparing one again adds none. `waits`: not tried yet */
type Asked = Map<string, { member: string; waits: boolean }>;
const asked = new WeakMap<CreatedRegistry, Asked>();
const askedIn = (ctx: ToolContext): Asked => asked.get(ctx.created) ?? new Map();
const keyOf = ({ member, text }: Dm): string => `${member}:${text}`;

function note(ctx: ToolContext, dm: Dm, waits: boolean): void {
  asked.set(ctx.created, askedIn(ctx).set(keyOf(dm), { member: dm.member, waits }));
}

// ───────────────────────────────────────────────────────────── the message and the log

async function noticeOf(ctx: ToolContext, userId: string, text: string): Promise<EmbedBuilder> {
  const user = await ctx.client.users.fetch(userId);
  const read = await modmailAccepts(ctx.client, ctx.guild, user).catch(() => false);
  return new EmbedBuilder()
    .setColor(0xe8ff47)
    .setTitle(`Message from the staff of ${ctx.guild.name}`.slice(0, 256))
    .setDescription(text)
    .setFooter({ text: read ? "Answer here and the staff will read it" : "Nobody reads answers here; ask in the server." });
}

const logChannelOf = (ctx: ToolContext) => ctx.guild.channels.cache.get(streamChannelId(ctx.settings, "mod") ?? "");
const membersRead = (ctx: ToolContext, channel: GuildBasedChannel | undefined): boolean => !!channel && nonStaffCanView(channel, rowsOf(ctx));
/** asked for in private on a server whose members can read the log: there it says neither the text nor who got it */
const staysPrivate = (ctx: ToolContext): boolean => ctx.replyVisibility === "private" && membersRead(ctx, logChannelOf(ctx));
/** who it is for, in the line of a DM that was sent: the mod log gets it too */
const nameFor = (ctx: ToolContext, userId: string): string => (staysPrivate(ctx) ? "a member" : `<@${userId}>`);

/** who asked and to whom; the text only where nobody but staff can read it */
async function logDm(ctx: ToolContext, userId: string, text: string, sent: boolean): Promise<void> {
  const hidden = membersRead(ctx, logChannelOf(ctx));
  const embed = new EmbedBuilder()
    .setColor(0xe8ff47)
    .setTitle("Staff message by DM")
    .setDescription(hidden ? `${plural(text.length, "character")}; the text isn't shown because members can read this channel.` : text)
    .addFields(
      ...(staysPrivate(ctx) ? [] : [{ name: "To", value: `<@${userId}> (\`${userId}\`)`, inline: true }]),
      { name: "Asked by", value: `<@${ctx.member.id}> (\`${ctx.member.id}\`)`, inline: true },
    )
    .setTimestamp(new Date());
  if (!sent) embed.addFields({ name: "Note", value: DM_NOT_DELIVERED });
  await postLog(ctx.guild, ctx.settings, "mod", { embeds: [embed] }).catch(() => undefined);
}

// ───────────────────────────────────────────────────────────── the tool

const dmInput = z.object({ member: z.string(), text: z.string() }).strict();
const dmUndo = z.object({ member: z.string(), channel: z.string(), message: z.string() }).strict();

const DM_NEEDS_STAFF_CHANNEL = "That DM needs your OK on a card, and everyone here would read it. Ask me in a staff channel.";

const dmMember: AgentTool<z.infer<typeof dmInput>, Dm> = {
  name: DM_TOOL,
  group: "members",
  description:
    "Send one member a private message from this server's staff, when staff ask you to tell them something. Write what the asker wants said and nothing they didn't ask for; never about ZARU itself, its features, votes or premium. A text with a link, or a second DM in one request, goes on the approval card.",
  inputSchema: toolSchema({ member: p.str(`${MEMBER_REF}; "me" for the asker`), text: p.str("Up to 1500 characters; no greeting from ZARU, no name of the asker") }),
  input: dmInput,
  modes: MODES,
  minRank: "mod",
  askerPerms: ["ModerateMembers"],
  botPerms: [],
  risk: "low",
  commands: commandFamily("modmail"),
  targetRule: "affect",
  async prepare(input, ctx) {
    if (!guildAiPolicy(ctx.guild).home) throw new ToolRefusal("unsupported", "ZARU sends DMs for the staff of its own server only.");
    const member = await resolveMember(ctx, input.member, { exact: true, allowSelf: true });
    if (member.user.bot) throw new ToolRefusal("invalid", "Bots don't get DMs.");
    if (member.id !== ctx.member.id) requireMemberTarget(ctx, member, { rule: "affect", protectedApplies: false });
    const text = checkPostText(ctx, input.text);
    if (text.length > TEXT_MAX) throw new ToolRefusal("invalid", `That's ${text.length} characters; a DM takes ${TEXT_MAX}.`);
    const links = await checkLinks(ctx, text);
    const dm: Dm = { member: member.id, text };
    const known = askedIn(ctx);
    await requireRoom(ctx, member.id, [...known].flatMap(([key, other]) => (other.waits && key !== keyOf(dm) ? [other.member] : [])));
    const [first = keyOf(dm)] = known.keys();
    const second = first !== keyOf(dm);
    const needsCard = links.length > 0 || second;
    const warnings = [...links.map((link) => `It links to ${link}`), ...(second ? ["ℹ️ Not the only DM of this request."] : []), ...(staysPrivate(ctx) ? [`ℹ️ It goes to <@${member.id}>.`] : [])];
    // its card would stand in the channel, also when the request was private
    if ((needsCard || ctx.tainted()) && ctx.replyVisibility === "private" && membersRead(ctx, ctx.channel)) throw new ToolRefusal("protected", DM_NEEDS_STAFF_CHANNEL);
    note(ctx, dm, true);
    // this line is also what others read when the DM can't be undone, wherever that is said
    const unnamed = staysPrivate(ctx) || (ctx.replyVisibility === "private" && membersRead(ctx, ctx.channel));
    return {
      input: dm,
      summary: `send ${unnamed ? "a member" : `<@${member.id}>`} a message from the staff`,
      risk: needsCard ? "confirm" : "low",
      targets: [targetOf(member)],
      text,
      ...(warnings.length ? { warnings } : {}),
      effect: stepEffect({}),
      velocity: [{ kind: "dm", established: 1, fresh: 0 }],
    };
  },
  async execute({ input }, ctx) {
    const { member, text } = input;
    // from here on the ledger counts it
    note(ctx, input, false);
    try {
      const dm = await ctx.client.users.createDM(member);
      const sent = await dm.send({ embeds: [await noticeOf(ctx, member, text)], allowedMentions: { parse: [] } });
      await logDm(ctx, member, text, true);
      return {
        ok: true,
        summary: `sent ${nameFor(ctx, member)} a message from the staff`,
        undo: { tool: DM_TOOL, data: { member, channel: dm.id, message: sent.id }, summary: "delete that DM from the staff; they may have read it already", fidelity: "partial" },
      };
    } catch (err) {
      const code = discordCode(err);
      if (code === 50007 || code === 50278) {
        await logDm(ctx, member, text, false);
        return { ok: false, summary: DMS_CLOSED };
      }
      if (code === 40003) return { ok: false, summary: "Discord doesn't let me write to more people right now, so I didn't send it. Try again later." };
      throw err;
    }
  },
  prepareUndo(data) {
    const plan = undoData(dmUndo, data);
    return Promise.resolve({
      input: plan as JsonValue,
      summary: "delete that DM from the staff",
      risk: "low",
      targets: [{ kind: "user", id: plan.member, label: plan.member }],
      effect: stepEffect({ restores: true }),
    });
  },
  async undo(prepared, ctx) {
    const plan = undoData(dmUndo, prepared.input);
    try {
      await ctx.client.rest.delete(Routes.channelMessage(plan.channel, plan.message), { reason: auditReason(ctx.auditReason, "undo") });
    } catch (err) {
      if (discordCode(err) !== 10008) throw err;
      return { ok: false, summary: "that message is already gone" };
    }
    return { ok: true, summary: "deleted that DM from the staff; they may have read it before" };
  },
  // the text stays out of the ledger: its log is the mod log's
  redact: ({ member, text }) => ({ member, length: text.length }),
};

export const DM_TOOLS = [dmMember];
