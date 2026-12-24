// Shared by the content tools' tests: the standard world plus the Discord routes these tools use, settings that are
// really saved, and "say it", "run it", "undo it" the way the loop and the buttons do.
import { ChannelType, Collection, type GuildMember } from "discord.js";
import type { GuildSettings } from "@knox/config";
import { createRegistry, jsonRoundTripProblems } from "../../../registry.js";
import { setAgentRuntime } from "../../../runtime.js";
import { executeStep, prepareCall, prepareUndoStep } from "../../../step.js";
import { baseFor, contextFor, createWorld, discordError, nextId, type ContextOptions, type World } from "../../../testing/fakes.js";
import type { AnyAgentTool, AttachmentRef, JsonObject, Prepared } from "../../../types.js";
import { CONTENT_TOOLS } from "../index.js";

type Raw = Record<string, any>;

export type ContentWorld = World & {
  /** the server as Discord holds it now: what PATCH /guilds/:id changed */
  guildRaw: Raw;
  incidents: { invites_disabled_until: string | null; dms_disabled_until: string | null };
  events: Map<string, Raw>;
  invites: Map<string, Raw>;
  /** ZARU's settings as saved now */
  live(): GuildSettings;
};

export function contentWorld(opts: { mfa?: boolean } = {}): ContentWorld {
  const world = createWorld(opts);
  const { rest, home, guild } = world;
  const rawGuild = () => ({ ...(home as unknown as { rawGuild(): Raw }).rawGuild(), ...guildRaw });
  const guildRaw: Raw = {};
  const incidents: ContentWorld["incidents"] = { invites_disabled_until: null, dms_disabled_until: null };
  const events = new Map<string, Raw>();
  const invites = new Map<string, Raw>();
  const zaru = { id: world.me.id, username: "ZARU", discriminator: "0", avatar: null, bot: true };

  // discord.js looks an unknown emoji up here; it is set as soon as a real bot is ready
  Object.assign(world.client, { application: { id: world.me.id, emojis: { cache: new Collection() } } });
  // what @everyone may do on a server nobody changed
  home.setPerms(guild.id, ["ViewChannel", "SendMessages", "SendMessagesInThreads", "ReadMessageHistory", "EmbedLinks", "AttachFiles", "AddReactions", "SendPolls", "Connect", "Speak", "CreateInstantInvite", "ChangeNickname"]);

  rest.on("PATCH", /^\/guilds\/\d+$/, (c) => {
    Object.assign(guildRaw, c.body, typeof c.body?.icon === "string" ? { icon: `hash${nextId().slice(-4)}` } : {});
    return rawGuild();
  });
  rest.on("GET", /^\/guilds\/\d+$/, () => ({ ...rawGuild(), incidents_data: incidents }));
  rest.on("PUT", /^\/guilds\/\d+\/incident-actions$/, (c) => Object.assign(incidents, { invites_disabled_until: c.body.invites_disabled_until ?? null, dms_disabled_until: c.body.dms_disabled_until ?? null }));

  rest.on("POST", /^\/guilds\/\d+\/emojis$/, (c) => ({ id: nextId(), name: c.body.name, roles: [], user: zaru, require_colons: true, managed: false, animated: false, available: true }));
  rest.on("GET", /^\/guilds\/\d+\/emojis\/(\d+)$/, (_c, m) => {
    const known = guild.emojis.cache.get(m[1]!);
    if (!known) throw discordError(10014, "Unknown Emoji", 404);
    return { id: known.id, name: known.name, roles: [], managed: false, animated: false, available: true };
  });
  rest.on("DELETE", /^\/guilds\/\d+\/emojis\/(\d+)$/, (_c, m) => {
    guild.emojis.cache.delete(m[1]!);
  });

  rest.on("POST", /^\/guilds\/\d+\/scheduled-events$/, (c) => {
    const event = { id: nextId(), guild_id: guild.id, channel_id: null, status: 1, creator_id: world.me.id, entity_id: null, entity_metadata: null, description: null, ...c.body };
    events.set(event.id, event);
    return event;
  });
  rest.on("GET", /^\/guilds\/\d+\/scheduled-events\/(\d+)$/, (_c, m) => {
    const found = events.get(m[1]!);
    if (!found) throw discordError(10070, "Unknown Guild Scheduled Event", 404);
    return found;
  });
  rest.on("DELETE", /^\/guilds\/\d+\/scheduled-events\/(\d+)$/, (_c, m) => {
    events.delete(m[1]!);
  });

  rest.on("POST", /^\/channels\/(\d+)\/invites$/, (c, m) => {
    const code = `inv${nextId().slice(-6)}`;
    const raw = { code, type: 0, channel: { id: m[1], name: "x", type: ChannelType.GuildText }, guild: { id: guild.id, name: guild.name }, inviter: zaru, max_age: c.body?.max_age ?? 0, max_uses: c.body?.max_uses ?? 0, uses: 0, temporary: false, created_at: new Date().toISOString() };
    invites.set(code, raw);
    return raw;
  });
  rest.on("GET", /^\/invites\/([\w-]+)$/, (_c, m) => {
    const found = invites.get(m[1]!);
    if (!found) throw discordError(10006, "Unknown Invite", 404);
    return found;
  });
  rest.on("DELETE", /^\/invites\/([\w-]+)$/, (_c, m) => {
    const found = invites.get(m[1]!);
    invites.delete(m[1]!);
    return found;
  });

  rest.on("GET", /^\/guilds\/\d+\/auto-moderation\/rules$/, () => []);
  rest.on("POST", /^\/guilds\/\d+\/auto-moderation\/rules$/, (c) => ({ id: nextId(), guild_id: guild.id, creator_id: world.me.id, trigger_metadata: {}, actions: [], exempt_roles: [], exempt_channels: [], enabled: true, ...c.body }));

  return Object.assign(world, { guildRaw, incidents, events, invites, live: () => world.client.guildConfig.peek(guild.id)!.settings });
}

/** an emoji the server already has */
export function addEmoji(w: World, name: string, over: Raw = {}): string {
  const id = nextId(Date.UTC(2021, 0, 1));
  (w.guild.emojis as any)._add({ id, name, roles: [], managed: false, animated: false, available: true, require_colons: true, ...over });
  return id;
}

export function picture(author: GuildMember, over: Partial<AttachmentRef> = {}): AttachmentRef {
  return { url: `https://cdn.discordapp.com/attachments/1/2/${over.name ?? "cat.png"}`, name: "cat.png", contentType: "image/png", size: 1_000, authorId: author.id, messageId: "1", ...over };
}

export function toolNamed(name: string): AnyAgentTool {
  const tool = CONTENT_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool called ${name}`);
  return tool;
}

/** what the model's call becomes: the checked step, or the refusal */
export async function say(w: World, name: string, member: GuildMember, input: JsonObject, opts: ContextOptions = {}) {
  const ctx = await contextFor(w, member, opts);
  const result = await prepareCall(toolNamed(name), input, ctx);
  if (result.ok) {
    const problems = jsonRoundTripProblems(result.prepared as unknown);
    if (problems.length) throw new Error(`${name} prepared something that isn't JSON: ${problems.join(", ")}`);
  }
  return result;
}

/** the prepared step; fails the test when it was refused */
export async function step(w: World, name: string, member: GuildMember, input: JsonObject, opts: ContextOptions = {}): Promise<Prepared> {
  const result = await say(w, name, member, input, opts);
  if (!result.ok) throw new Error(`${name} was refused: ${result.error}`);
  return result.prepared;
}

/** the refusal; fails the test when it wasn't refused */
export async function refusal(w: World, name: string, member: GuildMember, input: JsonObject, opts: ContextOptions = {}): Promise<string> {
  const result = await say(w, name, member, input, opts);
  if (result.ok) throw new Error(`${name} was not refused: ${result.prepared.summary}`);
  return result.error;
}

/** prepares and runs it, as after an immediate call or a tap on Approve; `meanwhile` is what happened between the two */
export async function perform(w: World, name: string, member: GuildMember, input: JsonObject, opts: ContextOptions = {}, meanwhile?: () => void) {
  const ctx = await contextFor(w, member, opts);
  const tool = toolNamed(name);
  const result = await prepareCall(tool, input, ctx);
  if (!result.ok) throw new Error(`${name} was refused: ${result.error}`);
  const { prepared, rawInput } = result;
  meanwhile?.();
  const done = await executeStep({ tool, rawInput, prepared, ctx, requesterId: member.id, queuedRisk: prepared.risk });
  const row = done.executed.actionId === null ? null : await w.store.actions.get(w.guild.id, done.executed.actionId);
  return { prepared, ctx, row, ...done };
}

/** Undo pressed on an action: its reverse step as the presser would see it */
export async function press(w: World, actionId: number, presser: GuildMember, opts: ContextOptions = {}) {
  setAgentRuntime({ registry: createRegistry(CONTENT_TOOLS, { env: {} }), store: w.store });
  const action = (await w.store.actions.get(w.guild.id, actionId))!;
  return prepareUndoStep({ action, base: await baseFor(w, presser, opts), presserId: presser.id, signal: new AbortController().signal, store: w.store });
}

/** Undo pressed, and approved when it needs a card */
export async function takeBack(w: World, actionId: number, presser: GuildMember) {
  const reverse = await press(w, actionId, presser);
  if (!reverse.ok) throw new Error(`the undo was refused: ${reverse.error}`);
  const problems = jsonRoundTripProblems(reverse.prepared as unknown);
  if (problems.length) throw new Error(`the undo isn't JSON: ${problems.join(", ")}`);
  // the step takes the Undo itself and reads what to put back from the action's row
  const done = await executeStep({ tool: reverse.tool, rawInput: null, prepared: reverse.prepared, ctx: reverse.ctx, requesterId: presser.id, queuedRisk: reverse.prepared.risk, undo: { actionId, data: null, claim: true } });
  const state = (await w.store.actions.get(w.guild.id, actionId))!.undoState;
  if (state !== (done.executed.ok ? "done" : "available")) throw new Error(`the undo ${done.executed.ok ? "worked" : "failed"}, but its action says "${state}": ${done.executed.line}`);
  return { prepared: reverse.prepared, ...done };
}
