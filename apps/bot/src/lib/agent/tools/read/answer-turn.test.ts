// Staff in an answer turn (/ask, the AI channel): the whole loop, because only it decides who reads the reply.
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
import { baseFor } from "../../testing/fakes.js";
import { calls, says, scriptedClaude, toolResults, toolUse } from "../../testing/fake-claude.js";
import type { AgentMode, JsonValue, TurnSpec } from "../../types.js";
import { READ_TOOLS } from "./index.js";
import { createReadWorld, type ReadWorld } from "./testing/fixture.js";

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

/** one lookup and an answer, in answer mode with a reply everyone in #general reads; `asker` is what the asker counts as */
async function ask(tool: string, input: JsonValue, asker: AgentMode, member: GuildMember = world.members.mod) {
  const registry = createRegistry(READ_TOOLS, { onInvalid: "throw", env: {} });
  const flags = { strict: true, web: true, fallbacks: true };
  const base = await baseFor(world, member, { replyVisibility: "public" });
  const shown: string[] = [];
  const claude = scriptedClaude([calls(toolUse(tool, input)), says(ANSWER)]);
  const spec: TurnSpec = {
    base: { ...base, asker: { ...base.asker, mode: asker } },
    entry: "message" as TurnSpec["entry"],
    system: [{ type: "text", text: "prompt" }],
    content: [{ type: "text", text: "a question" }],
    tainted: false,
    taintSources: [],
    nonce: "n0nce",
    seenIds: [world.guild.id, member.id, world.channels.general.id, ...world.guild.members.cache.keys(), ...world.guild.roles.cache.keys()],
    toolset: registry.toolset("answer", "mod", { search: true, fetch: true }, flags),
    limits: { ...AGENT_LIMITS.answer },
    flags,
    ui: { text: (text) => void shown.push(text), status: () => undefined, demoteText: () => undefined, sensitive: () => undefined, replace: async () => undefined },
    signal: new AbortController().signal,
    store: world.store,
    publicReply: true,
  };
  const result = await runTurn(spec, { request: claude.request });
  return { result, shown, read: toolResults(claude.requests.at(-1)!).at(-1)! };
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

describe("a staff member's question that everyone can read the answer to", () => {
  it.each(STAFF_LOOKUPS)("%s: staff details make the reply private", async (tool, input, staffWords) => {
    const { result, shown, read } = await ask(tool, input(world), "agent");
    expect(read.text).toMatch(staffWords);
    expect(result.sensitive).toBe(true);
    expect(shown.join("\n")).not.toContain(ANSWER);
  });

  it.each(STAFF_LOOKUPS)("%s: gives what members get when the turn counts as an answer", async (tool, input, staffWords) => {
    const { result, shown, read } = await ask(tool, input(world), "answer");
    expect(read.text).not.toMatch(staffWords);
    expect(result.sensitive).toBe(false);
    expect(shown.at(-1)).toBe(ANSWER);
  });

  it("says how staff can ask for what an answer leaves out", async () => {
    for (const [tool, input] of [["who_can_see", { subject: "everyone", place: "" }], ["list_server_items", { kind: "bans", query: "" }]] as const) {
      const { read } = await ask(tool, input, "answer");
      expect(read).toMatchObject({ failed: true });
      expect(read.text).toMatch(/You are staff: ask me with "zaru, …"/);
      expect((await ask(tool, input, "answer", world.members.member)).read.text).not.toMatch(/You are staff/);
    }
  });
});
