// edit_thread (channels-content.md §2.2): what staff do to one thread or forum post. An Undo is the opposite action,
// checked and rated like one asked for by hand.
import { ChannelFlags, ChannelType, RESTJSONErrorCodes, Routes, type AnyThreadChannel, type GuildForumTag } from "discord.js";
import { z } from "zod";
import { formatDuration, parseDuration } from "../../../../modules/moderation/lib/duration.js";
import { auditReason } from "../../audit.js";
import { ToolRefusal } from "../../errors.js";
import { commandFamily, requireChannelPerms, requireCommands, requireMemberTarget } from "../../gate.js";
import { stepEffect } from "../../policy.js";
import { lowerEnum, p, toolSchema } from "../../registry.js";
import { discordCode, resolveChannel, resolveMember, targetOf } from "../../resolve.js";
import { label, quoted } from "../../sanitize.js";
import { requireNoNewerAction } from "../../undo-kit.js";
import type { AgentTool, JsonValue, Prepared, StepEffect, ToolContext } from "../../types.js";
import { channelName, countText, requireTextRoom } from "./channels.js";
import { MODES, charge, joinAnd, plural, refuseLogChannel, refuseOpenTicket, undoData, undoneRow } from "./shared.js";

const ACTIONS = ["rename", "archive", "reopen", "lock", "unlock", "pin", "unpin", "slowmode", "add_tags", "remove_tags", "add_member", "remove_member", "delete"] as const;
type Action = (typeof ACTIONS)[number];

const SLOWMODE_MAX = 21_600;
const TAGS_MAX = 5;
/** archiving a pinned post unpins it: its Undo keeps that in `set` */
const PINNED = "pinned";

const threadInput = z.object({ thread: z.string(), action: lowerEnum(ACTIONS), value: z.string() }).strict();
/** `value`: the new name, the slowmode in seconds, tag ids with commas between, or a member id */
type Step = { thread: string; action: Action; value: string };
const undoShape = z.object({ thread: z.string(), action: z.enum(ACTIONS), value: z.string(), /** what ZARU had set, or PINNED */ set: z.string() }).strict();

const OPPOSITE: Record<Exclude<Action, "delete">, Action> = {
  rename: "rename",
  slowmode: "slowmode",
  archive: "reopen",
  reopen: "archive",
  lock: "unlock",
  unlock: "lock",
  pin: "unpin",
  unpin: "pin",
  add_tags: "remove_tags",
  remove_tags: "add_tags",
  add_member: "remove_member",
  remove_member: "add_member",
};

// ───────────────────────────────────────────────────────────── tags

/** a post's forum, or a refusal for a thread that isn't in one */
function forumOf(thread: AnyThreadChannel) {
  const { parent } = thread;
  if (!parent || !parent.isThreadOnly()) throw new ToolRefusal("invalid", "Only posts in a forum have tags and can be pinned.");
  return parent;
}

/** the forum's own tags for these names, whatever their case */
export function tagsNamed(forum: { id: string; availableTags: readonly GuildForumTag[] }, names: readonly string[]): GuildForumTag[] {
  const key = (name: string): string => name.trim().toLowerCase();
  const wanted = [...new Set(names.map(key).filter(Boolean))];
  const tags = wanted.map((name) => forum.availableTags.find((tag) => key(tag.name) === name));
  if (tags.includes(undefined)) {
    if (!forum.availableTags.length) throw new ToolRefusal("not_found", `<#${forum.id}> has no tags.`);
    throw new ToolRefusal("not_found", `<#${forum.id}> has no tag with that name; it has these.`, forum.availableTags.map((tag) => ({ id: tag.id, label: label(tag.name, 60) })));
  }
  if (tags.length > TAGS_MAX) throw new ToolRefusal("invalid", `A post has room for ${TAGS_MAX} tags.`);
  return tags as GuildForumTag[];
}

const isPinned = (post: AnyThreadChannel): boolean => post.flags.has(ChannelFlags.Pinned);
/** the one post its forum has at the top */
const pinnedIn = (thread: AnyThreadChannel): AnyThreadChannel | undefined => forumOf(thread).threads.cache.find(isPinned);

/** the post's tags as this step leaves them */
function tagsAfter(thread: AnyThreadChannel, { action, value }: Step): string[] {
  const ids = value.split(",");
  return action === "add_tags" ? [...new Set([...thread.appliedTags, ...ids])] : thread.appliedTags.filter((id) => !ids.includes(id));
}

// ───────────────────────────────────────────────────────────── the asker's words to a step

async function bind(ctx: ToolContext, thread: AnyThreadChannel, action: Action, raw: string): Promise<Step> {
  const step = (value = ""): Step => ({ thread: thread.id, action, value });
  switch (action) {
    case "rename":
      return step(channelName(ctx, raw));
    case "slowmode": {
      const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : /^(?:off|no|none)$/i.test(raw) ? 0 : parseDuration(raw);
      if (ms === null || ms > SLOWMODE_MAX * 1000) throw new ToolRefusal("invalid", `Give the slowmode in seconds, from 0 to ${SLOWMODE_MAX}.`);
      return step(String(Math.round(ms / 1000)));
    }
    case "add_tags":
    case "remove_tags": {
      const tags = tagsNamed(forumOf(thread), raw.split(","));
      if (!tags.length) throw new ToolRefusal("invalid", "Say which tags.");
      return step(tags.map((tag) => tag.id).join(","));
    }
    case "add_member":
    case "remove_member":
      return step((await resolveMember(ctx, raw, { allowSelf: raw !== "" })).id);
    default:
      return step();
  }
}

// ───────────────────────────────────────────────────────────── the step, checked against the live thread

type Checked = Pick<Prepared, "summary" | "velocity" | "warnings" | "irreversible"> & { effect: StepEffect };
const nothing = (thread: AnyThreadChannel, is: string): ToolRefusal => new ToolRefusal("invalid", `Nothing to change: <#${thread.id}> ${is}.`);

async function isInThread(thread: AnyThreadChannel, userId: string): Promise<boolean> {
  try {
    await thread.members.fetch({ member: userId, force: true });
    return true;
  } catch (err) {
    if (discordCode(err) === 10007) return false;
    throw err;
  }
}

async function checkMember(ctx: ToolContext, thread: AnyThreadChannel, { action, value: id }: Step): Promise<Checked> {
  const [who, where, isPrivate] = [`<@${id}>`, `<#${thread.id}>`, thread.type === ChannelType.PrivateThread];
  const member = await ctx.guild.members.fetch({ user: id, force: true }).catch(() => null);
  if (!member) throw new ToolRefusal("not_found", `${who} isn't on this server.`);
  const isIn = await isInThread(thread, id);
  if (action === "add_member") {
    await requireChannelPerms(ctx, thread, ["SendMessagesInThreads"]);
    if (member.user.bot) throw new ToolRefusal("protected", `${who} is a bot; use Discord's own tools for bots.`);
    if (isIn) throw nothing(thread, `has ${who} in it`);
    if (!thread.parent?.permissionsFor(member).has("ViewChannel")) throw new ToolRefusal("invalid", `${who} can't see <#${thread.parentId}>, so they couldn't open a thread in it.`);
    return {
      summary: `add ${who} to the ${isPrivate ? "private " : ""}thread ${where}`,
      effect: stepEffect(isPrivate ? { grants: true, access: [`${who} can read everything in ${where}, old messages too`], gains: `${id}:${thread.id}` } : {}),
    };
  }
  requireMemberTarget(ctx, member, { rule: "affect", allowSelf: true, protectedApplies: true });
  if (!isIn) throw nothing(thread, `doesn't have ${who} in it`);
  // out of a public thread they can come back by themselves, and nobody needs protecting from their own request
  const isPunished = isPrivate && id !== ctx.member.id;
  return {
    summary: `take ${who} out of the ${isPrivate ? "private " : ""}thread ${where}${isPrivate ? "" : "; they can join it again"}`,
    effect: stepEffect({ punishes: isPunished }),
    ...(isPunished ? { velocity: [charge("punish", member)] } : {}),
  };
}

async function check(ctx: ToolContext, thread: AnyThreadChannel, step: Step): Promise<Checked> {
  const { action, value } = step;
  const where = `<#${thread.id}>`;
  refuseLogChannel(ctx, thread);
  await requireChannelPerms(ctx, thread, ["ManageThreads"]);
  if (thread.archived && action === "archive") throw nothing(thread, "is archived");
  if (thread.archived && action !== "reopen" && action !== "delete") throw new ToolRefusal("invalid", `${where} is archived; reopen it first.`);
  switch (action) {
    case "rename":
      if (thread.name === value) throw nothing(thread, "has that name");
      requireTextRoom(thread.id, "name");
      return { summary: `rename the thread ${where} to ${quoted(value)}`, effect: stepEffect({}) };
    case "archive":
      return { summary: `archive the thread ${where}`, effect: stepEffect({}) };
    case "reopen":
      if (!thread.archived) throw nothing(thread, "is open");
      return { summary: `reopen the thread ${where}`, effect: stepEffect({}) };
    case "lock":
    case "unlock": {
      const isLock = action === "lock";
      requireCommands(ctx, commandFamily("lock"));
      if (!!thread.locked === isLock) throw nothing(thread, isLock ? "is locked" : "isn't locked");
      return { summary: `${action} the thread ${where}`, effect: stepEffect(isLock ? { raises: true } : { lowers: true, access: [`@everyone can now post in the thread ${where}`] }) };
    }
    case "pin":
    case "unpin": {
      const forum = forumOf(thread);
      if (isPinned(thread) === (action === "pin")) throw nothing(thread, action === "pin" ? "is pinned" : "isn't pinned");
      const other = action === "pin" && pinnedIn(thread);
      if (other) throw new ToolRefusal("limit", `A forum has room for one pinned post, and <#${other.id}> is it; unpin that one first.`);
      return { summary: action === "pin" ? `pin ${where} at the top of <#${forum.id}>` : `unpin ${where}`, effect: stepEffect({}) };
    }
    case "slowmode": {
      requireCommands(ctx, commandFamily("slowmode"));
      const [now, next] = [thread.rateLimitPerUser ?? 0, Number(value)];
      if (now === next) throw nothing(thread, "has that slowmode");
      return { summary: next ? `set the slowmode in ${where} to ${formatDuration(next * 1000)}` : `turn slowmode off in ${where}`, effect: stepEffect({ raises: next > now }) };
    }
    case "add_tags":
    case "remove_tags": {
      const forum = forumOf(thread);
      const names = value.split(",").map((id) => forum.availableTags.find((tag) => tag.id === id)?.name);
      if (names.includes(undefined)) throw new ToolRefusal("drift", "One of those tags is gone.");
      const after = tagsAfter(thread, step);
      if (after.length === thread.appliedTags.length) throw nothing(thread, action === "add_tags" ? "has that already" : "doesn't have that");
      if (after.length > TAGS_MAX) throw new ToolRefusal("limit", `A post has room for ${TAGS_MAX} tags; take one off first.`);
      if (!after.length && forum.flags.has(ChannelFlags.RequireTag)) throw new ToolRefusal("invalid", `Every post in <#${forum.id}> needs a tag; add another one first.`);
      const tags = joinAnd(names.map((name) => quoted(name!, 40)));
      return { summary: action === "add_tags" ? `tag ${where} with ${tags}` : `take the tag${names.length === 1 ? "" : "s"} ${tags} off ${where}`, effect: stepEffect({}) };
    }
    case "add_member":
    case "remove_member":
      return checkMember(ctx, thread, step);
    case "delete":
      if (thread.id === ctx.channel.id) throw new ToolRefusal("protected", "I won't delete the thread this conversation is in.");
      await refuseOpenTicket(ctx, thread);
      return {
        summary: `delete the thread ${where}`,
        irreversible: "its messages are gone for good",
        warnings: [`ℹ️ ${plural(thread.messageCount ?? 0, "message")}, started by <@${thread.ownerId}>`],
        effect: stepEffect({ destroys: true }),
        velocity: [charge("channel"), charge("channel_delete")],
      };
  }
}

// ───────────────────────────────────────────────────────────── doing it

/** what the Undo of this step sets: the old name or slowmode, of the tags only those the step changes, else the same again */
function undoValue(thread: AnyThreadChannel, { action, value }: Step): string {
  switch (action) {
    case "rename":
      return thread.name;
    case "slowmode":
      return String(thread.rateLimitPerUser ?? 0);
    case "add_tags":
    case "remove_tags":
      return value.split(",").filter((id) => thread.appliedTags.includes(id) === (action === "remove_tags")).join(",");
    default:
      return value;
  }
}

/** what Discord's error means here, where its own words say little; any other goes on as it is */
export function sayWhy(err: unknown): never {
  const code = discordCode(err);
  if (code === RESTJSONErrorCodes.MaximumActiveThreads) throw new ToolRefusal("limit", "This server has as many open threads as Discord allows; archive some first.");
  if (code === RESTJSONErrorCodes.MessageWasBlockedByAutomaticModeration || code === RESTJSONErrorCodes.TitleWasBlockedByAutomaticModeration) throw new ToolRefusal("blocked_text", "This server's AutoMod blocked that text.");
  throw err;
}

/** `thread`: read just now */
async function apply(ctx: ToolContext, thread: AnyThreadChannel, step: Step, reason: string): Promise<void> {
  const { action, value } = step;
  const { rest } = ctx.client;
  switch (action) {
    case "rename":
      countText(thread.id, "name");
      return void (await thread.setName(value, reason));
    case "archive":
      return void (await thread.setArchived(true, reason));
    case "reopen":
      return void (await thread.setArchived(false, reason));
    case "lock":
    case "unlock":
      return void (await thread.setLocked(action === "lock", reason));
    case "pin":
      return void (await thread.pin(reason));
    case "unpin":
      return void (await thread.unpin(reason));
    case "slowmode":
      return void (await thread.setRateLimitPerUser(Number(value), reason));
    case "add_tags":
    case "remove_tags":
      // Discord takes the whole list
      return void (await thread.setAppliedTags(tagsAfter(thread, step), reason));
    case "add_member":
      return void (await rest.put(Routes.threadMembers(thread.id, value), { reason }));
    case "remove_member":
      return void (await rest.delete(Routes.threadMembers(thread.id, value), { reason }));
    case "delete":
      return void (await thread.delete(reason));
  }
}

/** the thread as Discord has it, so a tag someone just set stays; one that went quiet isn't in ZARU's own list after a restart */
async function threadNow(ctx: ToolContext, id: string): Promise<AnyThreadChannel> {
  const thread = await ctx.guild.channels.fetch(id, { force: true }).catch(() => null);
  if (!thread?.isThread()) throw new ToolRefusal("drift", "That thread is gone.");
  return thread;
}

const editThread: AgentTool<z.infer<typeof threadInput>, Step> = {
  name: "edit_thread",
  group: "threads",
  description: "Change one thread or forum post. Tags and pins are for forum posts. An archived thread must be reopened before other changes. Deleting, unlocking, and adding to or taking out of a private thread go on the card.",
  inputSchema: toolSchema({
    thread: p.str('A mention, id, link, exact name, or "here"'),
    action: p.str("What to do", ACTIONS),
    value: p.str("rename: the new name; slowmode: seconds, 0 = off; tags: their names, with commas; member: one member. Else empty"),
  }),
  input: threadInput,
  modes: MODES,
  minRank: "mod",
  // Manage Threads, checked in the thread
  askerPerms: [],
  botPerms: [],
  risk: "low",
  commands: [],
  targetRule: "affect",
  mfa: true,
  async prepare(input, ctx) {
    const thread = (await resolveChannel(ctx, input.thread, { kinds: ["thread"], exact: true })) as AnyThreadChannel;
    const step = await bind(ctx, thread, input.action, input.value.trim());
    // what the effect says decides whether it waits for a card
    return { input: step, risk: "low", targets: [targetOf(thread)], ...(await check(ctx, thread, step)) };
  },
  async execute({ input: step, summary }, ctx) {
    const { action, value } = step;
    const thread = await threadNow(ctx, step.thread);
    const old = action === "rename" || action === "slowmode";
    const back = undoValue(thread, step);
    const set = old ? value : action === "archive" && isPinned(thread) ? PINNED : "";
    const snapshot = { name: thread.name, parent: thread.parentId, tags: thread.appliedTags, owner: thread.ownerId, messages: thread.messageCount };
    await apply(ctx, thread, step, auditReason(ctx.auditReason)).catch(sayWhy);
    if (action === "delete") return { ok: true, summary: `deleted the thread (id ${thread.id})`, snapshot };
    return {
      ok: true,
      summary: `done: ${summary}`,
      undo: {
        tool: "edit_thread",
        data: { thread: thread.id, action: OPPOSITE[action], value: back, set } satisfies z.infer<typeof undoShape>,
        summary: old ? `put the ${action === "rename" ? "name" : "slowmode"} of <#${thread.id}> back` : `${OPPOSITE[action].replace("_", " ")} <#${thread.id}> again`,
        fidelity: "full",
      },
    };
  },
  async prepareUndo(data, ctx) {
    const { set, ...step } = undoData(undoShape, data);
    const row = await undoneRow(ctx);
    const thread = await threadNow(ctx, step.thread);
    if ((step.action === "rename" && thread.name !== set) || (step.action === "slowmode" && String(thread.rateLimitPerUser ?? 0) !== set)) throw new ToolRefusal("drift", `Changed since: <#${thread.id}> isn't the way ZARU left it.`);
    const checked = await check(ctx, thread, step);
    await requireNoNewerAction(ctx, row, [thread.id]);
    const isName = step.action === "rename";
    const other = set === PINNED ? pinnedIn(thread) : undefined;
    return {
      input: data,
      risk: "low",
      targets: [targetOf(thread)],
      ...checked,
      // the old name may be someone else's words: for the person on the card only
      ...(isName ? { summary: `put the name of <#${thread.id}> back`, warnings: [`ℹ️ the old name: ${label(step.value, 100)}`] } : {}),
      ...(set !== PINNED ? {} : other ? { warnings: [`ℹ️ it was the pinned post before; now <#${other.id}> is`] } : { summary: `${checked.summary} and pin it again` }),
      effect: { ...checked.effect, restores: true },
    };
  },
  async undo(prepared, ctx) {
    const { set, ...step } = undoData(undoShape, prepared.input as JsonValue);
    const thread = await threadNow(ctx, step.thread);
    const reason = auditReason(ctx.auditReason, "undo");
    await apply(ctx, thread, step, reason).catch(sayWhy);
    if (set === PINNED && !pinnedIn(thread)) await thread.pin(reason);
    return { ok: true, summary: `done: ${prepared.summary}` };
  },
};

export const EDIT_THREAD_TOOLS = [editThread];
