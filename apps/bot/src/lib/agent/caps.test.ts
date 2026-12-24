import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-caps-${process.pid}.json`;
});

import * as claude from "../claude.js";
import { askerFrom } from "./gate.js";
import { capLine, checkTurnCaps, noteRefusedAnswer, raidOn, resetCapsForTests, takeAnswerPlace, type CapDecision } from "./caps.js";
import { createWorld, nextId, type World } from "./testing/fakes.js";
import { createMemoryStore } from "./testing/memory-store.js";
import type { AgentMode, AgentStore } from "./types.js";

const NOW = Date.UTC(2026, 11, 24, 12);
const MIDNIGHT = Date.UTC(2026, 11, 25);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let w: World;
let store: AgentStore;
let at: number;

beforeEach(() => {
  w = createWorld();
  at = NOW;
  store = createMemoryStore({ now: () => at });
  resetCapsForTests();
  for (const key of Object.keys(process.env)) if (/^AI_(?!SPEND_FILE)/.test(key)) vi.stubEnv(key, "");
  vi.stubEnv("AI_HOME_GUILDS", w.guild.id);
});
afterEach(() => vi.unstubAllEnvs());

const ask = async (over: { member?: GuildMember; mode?: AgentMode; rank?: "member" | "mod" | "owner"; channelId?: string; store?: AgentStore } = {}): Promise<CapDecision> => {
  const mode = over.mode ?? "answer";
  const member = over.member ?? (mode === "agent" ? w.members.mod : w.members.member);
  const asker = { ...askerFrom(member, over.rank ?? (mode === "agent" ? "mod" : "member"), w.channels.general.id), mode };
  return checkTurnCaps({ store: over.store ?? store, guild: w.guild, member, asker, mode, channelId: over.channelId ?? nextId(), now: new Date(at) });
};
const ok = (d: CapDecision) => {
  if (!d.ok) throw new Error(`refused: ${d.reason}`);
  return d;
};
const no = (d: CapDecision) => {
  if (d.ok) throw new Error("allowed");
  return d;
};

async function pastTurns(count: number, over: { userId?: string; mode?: AgentMode; webSearches?: number; costUsd?: number } = {}) {
  for (let i = 0; i < count; i++) {
    const id = `t${nextId()}`;
    await store.turns.start({ id, guildId: w.guild.id, channelId: w.channels.general.id, userId: over.userId ?? w.members.member.id, mode: over.mode ?? "answer", entry: "slash_ask", parentTurnId: null, question: "q" });
    await store.turns.finish(id, w.guild.id, { status: "answered", webSearches: over.webSearches ?? 0, costUsd: over.costUsd ?? 0 });
  }
}

describe("who gets no answers", () => {
  it("stays silent to someone who joined minutes ago or whose account is days old, and says when to come back", async () => {
    const fresh = w.home.addMember({ id: "300000000000000001", username: "fresh", joinedAt: at - 9 * MINUTE });
    expect(no(await ask({ member: fresh }))).toEqual({ ok: false, reason: "new_member", message: null, retryAt: at + MINUTE });
    at += 2 * MINUTE;
    ok(await ask({ member: fresh })).release();
    const baby = w.home.addMember({ id: nextId(at - 6 * 24 * HOUR), username: "baby", joinedAt: at - 5 * 24 * HOUR });
    const d = no(await ask({ member: baby }));
    expect(d).toMatchObject({ reason: "new_member", message: null });
    expect(d.retryAt).toBeGreaterThan(at + 23 * HOUR);
    expect(d.retryAt).toBeLessThanOrEqual(at + 25 * HOUR);
  });

  it("stays silent below staff while raid mode or a lockdown is on, and still answers staff", async () => {
    w.settings.moderation.raidMode = true;
    w.settings.moderation.raidModeUntil = new Date(at + HOUR).toISOString();
    expect(no(await ask())).toEqual({ ok: false, reason: "raid", message: null, retryAt: at + HOUR });
    ok(await ask({ member: w.members.mod, rank: "mod" })).release();
    ok(await ask({ mode: "agent" })).release();
    // over, although the job that switches it off hasn't run yet
    w.settings.moderation.raidModeUntil = new Date(at - 1).toISOString();
    ok(await ask()).release();
    w.settings.moderation.raidMode = false;
    w.home.setOverwrites(w.channels.general.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    w.settings.moderation.lockdownChannelIds = [w.channels.general.id];
    expect(no(await ask()).reason).toBe("raid");
  });

  it("answers members once the channels of an old lockdown are open again", async () => {
    w.settings.moderation.lockdownChannelIds = [w.channels.general.id, nextId()];
    ok(await ask()).release();
  });

  it("rests a member's AI for an hour after five refusals in an hour", async () => {
    const { id } = w.members.member;
    expect([0, 1, 2, 3].map((i) => noteRefusedAnswer(w.guild.id, id, at + i))).toEqual([false, false, false, false]);
    ok(await ask()).release();
    expect(noteRefusedAnswer(w.guild.id, id, at + 5)).toBe(true);
    const first = no(await ask());
    expect(first).toMatchObject({ reason: "paused", retryAt: at + 5 + HOUR });
    expect(first.message).toContain("<t:");
    expect(no(await ask()).message).toBeNull();
    ok(await ask({ member: w.members.vip })).release();
    at += HOUR + MINUTE;
    ok(await ask()).release();
  });

  it("rests nobody longer, and quiets no channel longer, when the clock is set back", async () => {
    const channelId = nextId();
    for (let i = 0; i < 6; i++) ok(await ask({ channelId })).release();
    expect(no(await ask({ channelId })).reason).toBe("channel_rate");
    for (let i = 0; i < 5; i++) noteRefusedAnswer(w.guild.id, w.members.member.id, at);
    expect(no(await ask({ channelId })).reason).toBe("paused");
    at -= 2 * HOUR;
    ok(await ask({ channelId })).release();
  });

  it("forgets refusals older than an hour", () => {
    for (let i = 0; i < 4; i++) expect(noteRefusedAnswer("g", "u", at)).toBe(false);
    expect(noteRefusedAnswer("g", "u", at + HOUR + 1)).toBe(false);
  });
});

describe("running turns", () => {
  it("allows three answers at once in a server, and gives a place back once", async () => {
    const open = [ok(await ask()), ok(await ask()), ok(await ask())];
    const d = no(await ask());
    expect(d.reason).toBe("busy");
    expect(d.message).toContain("busy");
    open[0]!.release();
    open[0]!.release();
    const again = ok(await ask());
    expect(no(await ask()).reason).toBe("busy");
    for (const turn of [...open, again]) turn.release();
  });

  it("says it is busy again once it was worth asking again, and names each reason once", async () => {
    vi.stubEnv("AI_ANSWERS_PER_GUILD", "1");
    const open = ok(await ask({ member: w.members.vip }));
    expect(no(await ask()).message).toContain("busy");
    expect(no(await ask()).message).toBeNull();
    at += 30_000;
    expect(no(await ask()).message).toContain("busy");
    open.release();
    await pastTurns(40);
    expect(no(await ask())).toMatchObject({ reason: "member_daily", message: expect.stringContaining("today") });
  });

  it("holds the place from the first moment, so a burst can't slip past", async () => {
    const all = await Promise.all(Array.from({ length: 6 }, () => ask()));
    expect(all.filter((d) => d.ok)).toHaveLength(3);
  });

  it("allows two staff turns, apart from the answers", async () => {
    ok(await ask());
    ok(await ask({ mode: "agent" }));
    ok(await ask({ mode: "agent" }));
    const d = no(await ask({ mode: "agent" }));
    expect(d).toMatchObject({ reason: "busy" });
    // staff always hear why
    expect(no(await ask({ mode: "agent" })).message).toBe(d.message);
  });

  it("limits answers over all servers", async () => {
    vi.stubEnv("AI_ANSWERS_PER_HOST", "2");
    ok(await ask());
    ok(await ask());
    expect(no(await ask()).reason).toBe("busy");
  });

  it("gives the place back when a cap refuses or the database fails", async () => {
    vi.stubEnv("AI_ANSWERS_PER_GUILD", "1");
    await pastTurns(40);
    expect(no(await ask()).reason).toBe("member_daily");
    const broken = { ...store, turns: { ...store.turns, countToday: async () => Promise.reject(new Error("db down")) } } as AgentStore;
    await expect(ask({ member: w.members.vip, store: broken })).rejects.toThrow("db down");
    ok(await ask({ member: w.members.vip })).release();
  });
});

describe("the day's caps", () => {
  it("answers a member 40 times a day and tells them once an hour", async () => {
    await pastTurns(39);
    ok(await ask()).release();
    await pastTurns(1);
    const first = no(await ask());
    expect(first).toMatchObject({ reason: "member_daily", retryAt: MIDNIGHT });
    expect(first.message).toContain(`<t:${MIDNIGHT / 1000}:R>`);
    expect(no(await ask()).message).toBeNull();
    at += HOUR + 1;
    expect(no(await ask()).message).not.toBeNull();
    at = MIDNIGHT + 1;
    ok(await ask()).release();
  });

  it("answers a member 60 times an hour", async () => {
    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "1000");
    for (let i = 0; i < 60; i++) ok(await ask()).release();
    expect(no(await ask())).toMatchObject({ reason: "member_hourly", retryAt: at + HOUR });
    ok(await ask({ member: w.members.vip })).release();
  });

  it("takes 150 requests a day from one staff member", async () => {
    await pastTurns(150, { userId: w.members.mod.id, mode: "agent" });
    expect(no(await ask({ mode: "agent" }))).toMatchObject({ reason: "staff_daily", retryAt: MIDNIGHT });
    // their answers are counted apart
    ok(await ask({ member: w.members.mod, rank: "mod" })).release();
  });

  it("answers six times a minute in one channel, silently after that", async () => {
    const channelId = w.channels.general.id;
    for (let i = 0; i < 6; i++) ok(await ask({ channelId })).release();
    expect(no(await ask({ channelId }))).toEqual({ ok: false, reason: "channel_rate", message: null, retryAt: at + MINUTE });
    ok(await ask()).release();
    at += MINUTE;
    ok(await ask({ channelId })).release();
  });

  it("gives other servers their own small budget, and answers stop at 80 % of it", async () => {
    vi.stubEnv("AI_HOME_GUILDS", nextId());
    await pastTurns(1, { costUsd: 0.19, userId: w.members.vip.id });
    expect(ok(await ask()).webSearch).toBe(true);
    await pastTurns(1, { costUsd: 0.01, userId: w.members.vip.id });
    expect(no(await ask())).toMatchObject({ reason: "guild_usd", retryAt: MIDNIGHT });
    // staff go on without the web, until the whole of it is spent
    const staff = ok(await ask({ mode: "agent" }));
    expect(staff).toMatchObject({ webSearch: false, searchesLeft: 0 });
    staff.release();
    await pastTurns(1, { costUsd: 0.05, userId: w.members.vip.id });
    expect(no(await ask({ mode: "agent" })).reason).toBe("guild_usd");
  });

  it("does not hold the home server to that", async () => {
    await pastTurns(1, { costUsd: 4, userId: w.members.vip.id });
    ok(await ask()).release();
  });

  it("says busy, not used up, when only running calls fill the budget", async () => {
    const blocked = vi.spyOn(claude, "blockedFor").mockReturnValue("reserve");
    const d = no(await ask({ mode: "agent" }));
    blocked.mockRestore();
    expect(d.reason).toBe("busy");
    expect(d.message).toContain("busy");
  });

  it("says until when AI rests when the budget is used up", async () => {
    vi.stubEnv("AI_DAILY_BUDGET_USD", "0");
    const d = no(await ask({ mode: "agent" }));
    expect(d.reason).toBe("budget");
    expect(d.message).toMatch(/AI rests until <t:\d+:t>/);
    expect(d.retryAt).toBeGreaterThan(Date.now());
  });
});

describe("web searches", () => {
  it("counts what the server has left", async () => {
    await pastTurns(1, { webSearches: 3, userId: w.members.vip.id });
    expect(ok(await ask())).toMatchObject({ webSearch: true, searchesLeft: 97, notice: null });
  });

  it("stops for a member after 8 answers that searched, and says so once", async () => {
    await pastTurns(8, { webSearches: 1 });
    const first = ok(await ask());
    expect(first).toMatchObject({ webSearch: false, searchesLeft: 0 });
    expect(first.notice).toContain("out of date");
    expect(ok(await ask()).notice).toBeNull();
    expect(ok(await ask({ member: w.members.vip })).webSearch).toBe(true);
  });

  it("stops for everyone after 100 in the server", async () => {
    await pastTurns(1, { webSearches: 100, userId: w.members.vip.id });
    expect(ok(await ask()).webSearch).toBe(false);
    expect(ok(await ask({ mode: "agent" }))).toMatchObject({ webSearch: false, searchesLeft: 0 });
  });

  it("is simply off with AI_WEB=off", async () => {
    vi.stubEnv("AI_WEB", "off");
    expect(ok(await ask())).toMatchObject({ webSearch: false, searchesLeft: null, notice: null });
  });

  it("is off too once Anthropic refused the web tools, without blaming a used-up day", async () => {
    vi.spyOn(claude, "currentApiFlags").mockImplementation((job) => ({ strict: true, web: job === "agent", fallbacks: false }));
    await pastTurns(8, { webSearches: 1 });
    expect(ok(await ask())).toMatchObject({ webSearch: false, searchesLeft: null, notice: null });
    expect(ok(await ask({ mode: "agent" })).webSearch).toBe(true);
    vi.restoreAllMocks();
  });
});

describe("capLine", () => {
  it("has a line for every reason, for commands that must answer", () => {
    for (const reason of ["member_daily", "member_hourly", "guild_daily", "guild_usd", "staff_daily", "budget", "paused", "busy", "new_member", "raid", "channel_rate"] as const) {
      expect(capLine(reason, null).length).toBeGreaterThan(10);
      expect(capLine(reason, NOW)).not.toMatch(/undefined|null|NaN/);
    }
  });
});

describe("a help channel", () => {
  const look = (member = w.members.member, channelId = "1") => checkTurnCaps({ store, guild: w.guild, member, asker: { ...askerFrom(member, "member", channelId), mode: "answer" }, mode: "answer", channelId, now: new Date(at), countAnswer: false });

  it("looks at the places without taking them, and tells nobody", async () => {
    for (let i = 0; i < 40; i++) ok(await look()).release();
    vi.stubEnv("AI_MEMBER_DAILY_ANSWERS", "1");
    await pastTurns(1);
    expect(no(await look())).toMatchObject({ reason: "member_daily", message: null });
    // the first refusal of an ordinary question still says why
    expect(no(await ask()).message).toBeTruthy();
  });

  it("takes them when it really answers: a line only the channel's, an answer the member's hour too", async () => {
    let lines = 0;
    while (takeAnswerPlace(w.guild.id, "1", "1", "line", at)) lines++;
    expect(lines).toBe(6);
    expect(no(await look())).toMatchObject({ reason: "channel_rate" });
    at += MINUTE;
    ok(await look()).release();
    let answers = 0;
    while (takeAnswerPlace(w.guild.id, w.members.member.id, `c${answers}`, "answer", at)) answers++;
    expect(answers).toBeGreaterThan(0);
    expect(no(await look(w.members.member, "other"))).toMatchObject({ reason: "member_hourly" });
    expect(takeAnswerPlace(w.guild.id, w.members.member.id, "other", "line", at)).toBe(true);
    ok(await look(w.members.vip, "third")).release();
  });

  it("knows raid mode, until it ends", () => {
    const { moderation } = w.settings;
    expect(raidOn(w.guild, moderation, at)).toBeNull();
    moderation.raidMode = true;
    expect(raidOn(w.guild, moderation, at)).toEqual({ retryAt: null });
    moderation.raidModeUntil = new Date(at + HOUR).toISOString();
    expect(raidOn(w.guild, moderation, at)).toEqual({ retryAt: at + HOUR });
    expect(raidOn(w.guild, moderation, at + HOUR)).toBeNull();
  });
});
