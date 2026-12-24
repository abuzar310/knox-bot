// What the stress tests share: seeded randomness, many servers at once, a turn from the first word to the posted answer
// (as wiring runs it), buttons, a stand-in for time, and a "process" that can end at any operation. Everything is fake
// except ZARU's own code: no test here can reach Discord or Claude. Tests only.
import { ChannelType, Message, type ButtonInteraction, type Guild, type GuildMember, type GuildTextBasedChannel, type NonThreadGuildBasedChannel } from "discord.js";
import { vi } from "vitest";
import type { claudeToolRequest } from "../../claude.js";
import { checkTurnCaps, resetCapsForTests, type CapReason } from "../caps.js";
import { resetBatchStateForTests } from "../batch.js";
import { AGENT_LIMITS } from "../flags.js";
import { agentRankOf } from "../gate.js";
import { runTurn } from "../loop.js";
import { createRegistry } from "../registry.js";
import { resetRestGuardForTests } from "../rest-guard.js";
import { setAgentRuntime } from "../runtime.js";
import { contextBaseFor } from "../step.js";
import { ZARU_PERMS, createFakeDiscord, type FakeDiscord, type FakeServer } from "../testing/fakes.js";
import { MEMBER_TOOLS } from "../tools/members/index.js";
import { tableDb } from "../tools/members/testing/table-db.js";
import type { AgentStore, AnyAgentTool, NewPlan, PlannedStep, PlanRecord, ToolRegistry, TurnLimits, TurnResult, TurnSpec } from "../types.js";
import { approvalCard, rowsOf } from "../ui/cards.js";
import { resetLeakGuardForTests } from "../ui/leak-guard.js";
import { registerRunningTurn, resetRunningForTests } from "../ui/running.js";
import { resetSchedulerForTests } from "../ui/scheduler.js";
import { createStreamer } from "../ui/streamer.js";

/** STRESS_SCALE=10 makes the runs ten times as big; the default finishes in seconds. By hand, from apps/bot: STRESS_SCALE=10 npx vitest run src/lib/agent/stress */
export const SCALE = Math.max(1, Number(process.env.STRESS_SCALE) || 1);

/** a test's time limit, for its size */
export const LIMIT = 60_000 * SCALE;

/** the same seed gives the same run (mulberry32) */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** lets everything that is ready run, so the fake clock never overtakes the work it times */
async function idle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** moves the fake clock until this settles; false when it hasn't after `limitMs` of it */
export async function within(work: Promise<unknown>, limitMs: number, stepMs = 100): Promise<boolean> {
  let settled = false;
  const mark = () => void (settled = true);
  work.then(mark, mark);
  await idle();
  for (let spent = 0; !settled && spent < limitMs; spent += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
    await idle();
  }
  return settled;
}

/** what a new process starts with */
export function newProcess(): void {
  resetBatchStateForTests();
  resetRestGuardForTests();
  resetRunningForTests();
  resetSchedulerForTests();
  resetLeakGuardForTests();
  resetCapsForTests();
}

// ───────────────────────────────────────────────────────────── many servers

type Room = GuildTextBasedChannel & NonThreadGuildBasedChannel;
export type Town = { server: FakeServer; guild: Guild; rooms: Room[]; log: Room; mods: GuildMember[]; people: GuildMember[] };

export function towns(count: number, size: { mods: number; people: number; rooms?: number }): { discord: FakeDiscord; towns: Town[] } {
  const discord = createFakeDiscord();
  discord.client.db = tableDb().db;
  const list = Array.from({ length: count }, (_, n): Town => {
    const server = discord.addServer({ name: `Town ${n}` });
    const mod = server.addRole({ name: "Mod", position: 5, perms: ["KickMembers", "BanMembers", "ModerateMembers", "ManageMessages", "ManageChannels", "ManageRoles", "ManageNicknames"] });
    const zaru = server.addRole({ name: "ZARU", position: 10, perms: ZARU_PERMS, botId: discord.botId });
    server.mapRank(mod.id, "mod");
    server.setRoles(discord.botId, [zaru.id]);
    const rooms = Array.from({ length: size.rooms ?? 1 }, (_r, i) => server.addChannel({ name: `room-${i}` }) as Room);
    const log = server.addChannel({ name: "mod-log", type: ChannelType.GuildText, overwrites: [{ id: server.guild.id, deny: ["ViewChannel"] }, { id: mod.id, allow: ["ViewChannel"] }] }) as Room;
    server.settings.logChannelId = log.id;
    const mods = Array.from({ length: size.mods }, (_m, i) => server.addMember({ username: `mod${n}x${i}`, roles: [mod.id] }));
    const people = Array.from({ length: size.people }, (_p, i) => server.addMember({ username: `person${n}x${i}` }));
    return { server, guild: server.guild, rooms, log, mods, people };
  });
  return { discord, towns: list };
}

/** Discord answers after a while, and now and then not at all */
export function slowRest(discord: FakeDiscord, random: () => number, opts: { maxMs: number; failShare?: number; onCall?: () => void }): void {
  const rest = discord.client.rest as unknown as { request: (options: unknown) => Promise<unknown> };
  const real = rest.request;
  rest.request = async (options) => {
    opts.onCall?.();
    await pause(random() * opts.maxMs);
    if (random() < (opts.failShare ?? 0)) throw new Error("Discord answered 500");
    return real(options);
  };
}

/** a store whose every call goes through `around` */
export function wrapStore(store: AgentStore, around: (name: string, run: () => Promise<unknown>) => Promise<unknown>): AgentStore {
  return Object.fromEntries(
    Object.entries(store).map(([group, methods]) => [
      group,
      Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, (...args: unknown[]) => around(`${group}.${name}`, () => (method as (...a: unknown[]) => Promise<unknown>)(...args))])),
    ]),
  ) as unknown as AgentStore;
}

// ───────────────────────────────────────────────────────────── one turn, as wiring runs it

export type Asked = { ok: false; reason: CapReason; message: string | null } | { ok: true; result: TurnResult; messageIds: string[]; ms: number };

let turnCount = 0;
export const registryOf = (tools: readonly AnyAgentTool[] = MEMBER_TOOLS): ToolRegistry => createRegistry(tools, { env: {} });

export async function askZaru(input: {
  discord: FakeDiscord;
  store: AgentStore;
  registry: ToolRegistry;
  member: GuildMember;
  channel: GuildTextBasedChannel;
  words: string;
  request?: typeof claudeToolRequest;
  limits?: Partial<TurnLimits>;
  onStart?: (turnId: string, stop: AbortController) => void;
}): Promise<Asked> {
  const { discord, store, registry, member, channel } = input;
  const { guild } = member;
  const config = await discord.client.guildConfig.get(guild.id);
  const rank = agentRankOf(member, config.permissionRows);
  const mode = rank === "mod" || rank === "admin" || rank === "owner" ? ("agent" as const) : ("answer" as const);
  const asker = { userId: member.id, rank, mode, channelId: channel.id } as TurnSpec["base"]["asker"];
  const caps = await checkTurnCaps({ store, guild, member, asker, mode, channelId: channel.id });
  if (!caps.ok) return caps;
  const started = Date.now();
  const turnId = `s${(++turnCount).toString(36).padStart(11, "0")}`;
  const stop = new AbortController();
  const forget = registerRunningTurn(turnId, member.id, stop);
  try {
    await store.turns.start({ id: turnId, guildId: guild.id, channelId: channel.id, userId: member.id, mode, entry: "mention", parentTurnId: null, question: input.words });
    const question = askedIn(discord, channel, member, input.words);
    const ui = createStreamer({ kind: "reply", message: question }, { turnId, askerId: member.id, question: input.words, mode, deep: false, publicReply: true, showStop: true, blockedWords: [] });
    input.onStart?.(turnId, stop);
    const flags = { strict: true, web: true, fallbacks: false };
    const base = await contextBaseFor({ client: discord.client, guild, channel, member, turnId, instruction: input.words, replyVisibility: "public" });
    const result = await runTurn(
      {
        base,
        entry: "mention",
        system: [{ type: "text", text: "prompt" }, { type: "text", text: "<zaru_context></zaru_context>" }],
        content: [{ type: "text", text: `<request from="<@${member.id}>">${input.words}</request>` }],
        tainted: false,
        taintSources: [],
        nonce: "n0nce",
        seenIds: [guild.id, member.id, ...(input.words.match(/\d{17,20}/g) ?? [])],
        toolset: registry.toolset(mode, rank, { search: caps.webSearch, fetch: caps.webSearch }, flags),
        limits: { ...AGENT_LIMITS[mode], ...input.limits },
        flags,
        ui,
        signal: stop.signal,
        store,
        publicReply: true,
      },
      input.request ? { request: input.request } : {},
    );
    const { messageIds } = await ui.finish(result, { color: "#5865f2" });
    await store.turns.finish(turnId, guild.id, {
      status: result.status,
      answer: result.text,
      model: result.usage.model,
      requests: result.usage.requests,
      tools: result.toolsUsed,
      webSearches: result.usage.webSearches,
      costUsd: result.usage.costUsd,
      tainted: result.tainted,
      sensitive: result.sensitive,
      planId: result.plan?.id ?? null,
      ms: result.usage.ms,
    });
    return { ok: true, result, messageIds, ms: Date.now() - started };
  } finally {
    forget();
    caps.release();
  }
}

/** the asker's own message, as the gateway would hand it over */
function askedIn(discord: FakeDiscord, channel: GuildTextBasedChannel, member: GuildMember, words: string): Message {
  const raw = { id: `${BigInt(Date.now() - 1_420_070_400_000) * 4_194_304n + BigInt(++turnCount % 4_194_304)}`, channel_id: channel.id, guild_id: member.guild.id, author: { id: member.id, username: member.user.username, discriminator: "0", avatar: null }, content: words, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [], attachments: [], embeds: [], components: [], pinned: false, type: 0, flags: 0 };
  return Reflect.construct(Message, [discord.client, raw]) as Message;
}

// ───────────────────────────────────────────────────────────── cards and buttons

type Place = { client: FakeDiscord["client"]; guild: Guild; store: AgentStore };

let planCount = 0;
/** a plan whose card is posted, as a finished turn leaves it */
export async function postCard(place: Place, channel: GuildTextBasedChannel, requesterId: string, steps: PlannedStep[], over: Partial<NewPlan> = {}): Promise<{ plan: PlanRecord; message: Message }> {
  const plan = await place.store.plans.create({
    id: `plan${(++planCount).toString(36)}`,
    guildId: place.guild.id,
    channelId: channel.id,
    requesterId,
    turnId: "t0testturn",
    instruction: "do them",
    steps,
    tainted: false,
    taintSources: [],
    askedAt: Date.now(),
    attachments: [],
    replyVisibility: "public",
    ttlMinutes: 10,
    ...over,
  });
  const view = approvalCard(plan, {});
  const message = await channel.send({ embeds: [view.embed], components: rowsOf(view.buttons) });
  await place.store.plans.setCard(plan.id, place.guild.id, message.channelId, message.id);
  return { plan, message };
}

/** a press on a button of this message, and what the presser was told */
export function press(place: Pick<Place, "client" | "guild">, member: GuildMember, message: Message, customId: string): { said: string[]; interaction: ButtonInteraction<"cached"> } {
  const said: string[] = [];
  const interaction: Record<string, unknown> = {
    customId,
    user: member.user,
    member,
    guild: place.guild,
    guildId: place.guild.id,
    channel: message.channel,
    channelId: message.channelId,
    message,
    client: place.client,
    deferred: false,
    replied: false,
    inCachedGuild: () => true,
    deferUpdate: async () => void (interaction.deferred = true),
    deferReply: async () => void (interaction.deferred = true),
    editReply: async (body: { content: string }) => void said.push(body.content),
    reply: async (body: { content: string }) => void said.push(body.content),
    followUp: async (body: { content: string }) => void said.push(body.content),
  };
  return { said, interaction: interaction as unknown as ButtonInteraction<"cached"> };
}

// ───────────────────────────────────────────────────────────── a process that ends

/** counts every operation that leaves the process; at number `endAt` it ends: before or after that one happened */
export function mortal(endAt: number, when: "before" | "after"): { around: <T>(run: () => Promise<T>) => Promise<T>; count: () => number; ended: Promise<void>; over: () => boolean } {
  let count = 0;
  let over = false;
  let end!: () => void;
  const ended = new Promise<void>((resolve) => (end = resolve));
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  return {
    async around(run) {
      if (over) return never();
      if (++count !== endAt) {
        const value = await run();
        return over ? never() : value;
      }
      over = true;
      if (when === "after") await run().catch(() => undefined);
      end();
      return never();
    },
    count: () => count,
    ended,
    over: () => over,
  };
}

export function useRuntime(store: AgentStore, registry: ToolRegistry = registryOf()): ToolRegistry {
  setAgentRuntime({ registry, store });
  return registry;
}
