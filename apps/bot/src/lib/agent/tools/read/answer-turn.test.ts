// What needs the whole loop to show. Staff details and who reads the reply: an answer turn (/ask, the AI channel)
// gives staff what members get, and a staff turn that members could read along goes private. And lists of the asker's
// own things, which are lookups although their tools can also write.
import type { GuildMember } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // loop.ts loads claude.ts, whose ledger must never be the bot's real one
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-answer-turn-${process.pid}.json`;
});

import { logger } from "../../../../logger.js";
import { AGENT_LIMITS } from "../../flags.js";
import { runTurn } from "../../loop.js";
import { createRegistry } from "../../registry.js";
import { resetRestGuardForTests } from "../../rest-guard.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contextBaseFor } from "../../step.js";
import { calls, says, scriptedClaude, toolResults, toolUse } from "../../testing/fake-claude.js";
import type { AgentMode, AnyAgentTool, JsonValue, TurnSpec } from "../../types.js";
import { READ_TOOLS } from "./index.js";
import { callAs, createReadWorld, everything, type ReadWorld } from "./testing/fixture.js";

const ANSWER = "Here is what I found.";
let world: ReadWorld;

beforeEach(async () => {
  world = createReadWorld();
  // nothing the moderator can open is narrower than #general, so only a staff detail can make a reply private
  world.home.setOverwrites(world.places.vipOnly.id, [{ id: world.guild.id, deny: ["ViewChannel"] }]);
  resetRestGuardForTests();
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
  await world.store.memories.add({ guildId: world.guild.id, scope: "server", subjectId: null, text: "the backup key is with the boss", authorId: world.guild.ownerId, audience: "staff", originTainted: false, sourceMessageId: null });
});
afterEach(() => {
  vi.restoreAllMocks();
  clearAgentRuntimeForTests();
});

type Asked = { member?: GuildMember; /** what the entry point says the turn is; without it the asker's own rank decides */ mode?: AgentMode; tools?: readonly AnyAgentTool[] };

/** one lookup and an answer in a `turn` of this kind, with a reply everyone in #general reads */
async function ask(turn: AgentMode, tool: string, input: JsonValue, { member = world.members.mod, mode, tools = READ_TOOLS }: Asked = {}) {
  const registry = createRegistry(tools, { onInvalid: "throw", env: {} });
  const flags = { strict: true, web: true, fallbacks: true };
  const { client, guild, store, channels } = world;
  const shown: string[] = [];
  const wentPrivate = vi.fn();
  const claude = scriptedClaude([calls(toolUse(tool, input)), says(ANSWER)]);
  const spec: TurnSpec = {
    base: await contextBaseFor({ client, guild, channel: channels.general, member, turnId: "t0testturn", instruction: "a question", replyVisibility: "public", mode }),
    entry: "message" as TurnSpec["entry"],
    system: [{ type: "text", text: "prompt" }],
    content: [{ type: "text", text: "a question" }],
    tainted: false,
    taintSources: [],
    nonce: "n0nce",
    seenIds: [guild.id, member.id, channels.general.id, ...guild.members.cache.keys(), ...guild.roles.cache.keys()],
    toolset: registry.toolset(turn, "mod", { search: true, fetch: true }, flags),
    limits: { ...AGENT_LIMITS[turn] },
    flags,
    ui: { text: (text) => void shown.push(text), status: () => undefined, demoteText: () => undefined, sensitive: wentPrivate, replace: async () => undefined },
    signal: new AbortController().signal,
    store,
    publicReply: true,
  };
  const result = await runTurn(spec, { request: claude.request });
  return { result, shown, wentPrivate, read: toolResults(claude.requests.at(-1)!).at(-1)! };
}

const STAFF_LOOKUPS: Array<[tool: string, input: (world: ReadWorld) => JsonValue, staffWords: RegExp]> = [
  ["member_info", (w) => ({ member: `<@${w.members.member.id}>` }), /staffOnly|warnings|walnut/],
  ["list_roles", () => ({ query: "" }), /keyPermissions/],
  ["role_info", (w) => ({ role: `<@&${w.roles.vip.id}>` }), /holders|askerCanManage/],
  ["channel_info", () => ({ channel: "here" }), /overwrites|nonStaffCanOpen/],
  ["who_can_see", (w) => ({ subject: `<@${w.members.vip.id}>`, place: `<#${w.channels.general.id}>` }), /"sees"/],
  ["list_events", () => ({ include_past: false }), /scheduledPosts|daily walnut post/],
  ["list_server_items", () => ({ kind: "bans", query: "" }), /walnut smuggling|500000000000000001/],
  ["server_faq", () => ({ query: "backup key" }), /with the boss/],
];

describe("staff details where members can read the reply", () => {
  it.each(STAFF_LOOKUPS)("%s: a staff turn gets them, and its reply goes private", async (tool, input, staffWords) => {
    const { result, shown, wentPrivate, read } = await ask("agent", tool, input(world));
    expect(read.text).toMatch(staffWords);
    expect(result.sensitive).toBe(true);
    expect(wentPrivate).toHaveBeenCalledOnce();
    expect(shown).toEqual([]);
  });

  // `undefined`: a turn whose entry point didn't say that it only answers. The loop decides by the turn, not by that
  describe.each([undefined, "answer"] as const)("an answer turn, started with mode %s", (mode) => {
    it.each(STAFF_LOOKUPS)("%s: gives staff what members get, in the open", async (tool, input, staffWords) => {
      const { result, shown, wentPrivate, read } = await ask("answer", tool, input(world), { mode });
      expect(read.text).not.toMatch(staffWords);
      expect(result.sensitive).toBe(false);
      expect(wentPrivate).not.toHaveBeenCalled();
      expect(shown.at(-1)).toBe(ANSWER);
    });
  });

  it.each(STAFF_LOOKUPS)("%s: a result that holds them makes an answer private too", async (tool, input, staffWords) => {
    const staff = await callAs(world, world.members.mod, tool, input(world));
    expect(everything(staff)).toMatch(staffWords);
    // said outright: in an answer turn a result that says nothing counts as open
    expect(staff.sensitive).toBe(true);
    const holdsThem = { prepare: async () => ({ input: {}, summary: "look it up", risk: "read" as const, targets: [] }), execute: async () => staff };
    const { result, shown, wentPrivate, read } = await ask("answer", tool, input(world), { tools: READ_TOOLS.map((one) => (one.name === tool ? { ...one, ...holdsThem } : one)) });
    expect(read.text).toMatch(staffWords);
    expect(result.sensitive).toBe(true);
    expect(wentPrivate).toHaveBeenCalledOnce();
    expect(shown.join("\n")).not.toContain(ANSWER);
  });

  it("says how staff can ask for what an answer leaves out", async () => {
    for (const [tool, input] of [["who_can_see", { subject: "everyone", place: "" }], ["list_server_items", { kind: "bans", query: "" }]] as const) {
      const { read } = await ask("answer", tool, input);
      expect(read).toMatchObject({ failed: true });
      expect(read.text).toMatch(/You are staff: ask me with "zaru, …"/);
      expect((await ask("answer", tool, input, { member: world.members.member })).read.text).not.toMatch(/You are staff/);
    }
  });
});

describe.each(["agent", "answer"] as const)("a list of one's own things in an %s turn", (turn) => {
  it.each([
    ["my_reminders", { action: "list", text: "", when: "", minutes: 0, id: 0 }],
    ["my_memory", { action: "list", text: "", id: 0 }],
  ] as const)("%s: is a lookup, and private only when there is something on it", async (tool, input) => {
    const { member, mod } = world.members;
    await world.store.memories.add({ guildId: world.guild.id, scope: "self", subjectId: member.id, text: "likes turnips", authorId: member.id, audience: "staff", originTainted: false, sourceMessageId: null });
    const empty = await ask(turn, tool, input);
    expect(empty.read.failed).toBe(false);
    expect(empty.result).toMatchObject({ status: "answered", sensitive: false, executed: [], plan: null });
    // one of the member's reminders is in the fixture
    if (turn === "answer") expect((await ask(turn, tool, input, { member })).result).toMatchObject({ sensitive: true, executed: [], plan: null });
    for (const { id } of [member, mod]) expect(await world.store.actions.recent(world.guild.id, { requesterId: id, limit: 5 })).toEqual([]);
  });
});

describe("a long read", () => {
  it("reaches Claude whole: fifty long posts each keep their line, and everybody's name is there", async () => {
    const { general } = world.channels;
    const writers = Array.from({ length: 50 }, (_, i) => world.home.addMember({ username: `writer${i}`, globalName: `Somebody with a rather long name ${i}` }));
    writers.forEach((writer, i) =>
      world.home.addMessage(general.id, {
        authorId: writer.id,
        content: `post number ${i}. ${"a.very.long.link.example.org/page ".repeat(20)}`,
        at: Date.now() - (60 - i) * 60_000,
        embeds: [{ type: "rich", title: `embed ${i}`, description: "words of an embed ".repeat(20) }],
      }),
    );
    const { read } = await ask("agent", "read_messages", { channel: "general", limit: 50, before: "", author: "" });
    expect(read.failed).toBe(false);
    // the names come first, so that not even a longer result would lose them
    expect(read.text.indexOf("writer49)")).toBeLessThan(read.text.indexOf("post number 0. "));
    for (let i = 0; i < 50; i++) {
      expect(read.text).toContain(`post number ${i}. `);
      expect(read.text).toContain(`[embed: embed ${i}`);
      expect(read.text).toContain(`writer${i})`);
    }
  });
});
