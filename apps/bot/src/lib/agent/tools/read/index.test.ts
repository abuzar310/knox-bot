import { afterEach, describe, expect, it, vi } from "vitest";
import type { GuildMember } from "discord.js";
import { resetBatchStateForTests } from "../../batch.js";
import { validateToolDefinition } from "../../registry.js";
import { contextFor } from "../../testing/fakes.js";
import { UNTRUSTED_MAX } from "../../sanitize.js";
import type { JsonValue, ToolOutcome } from "../../types.js";
import { READ_TOOLS } from "./index.js";
import { HOOK_TOKEN, SAID, createReadWorld, everything, expectClean, expectSources, toolNamed, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";
import { prepareCall } from "../../step.js";

afterEach(() => vi.restoreAllMocks());

const BOTH = ["agent", "answer"];
const STAFF = ["agent"];
/** design.md §2.1-§2.2: name, modes, rank, the asker's server permissions */
const TABLE: Array<[string, string[], string, string[]]> = [
  ["server_overview", BOTH, "member", []],
  ["list_channels", BOTH, "member", []],
  ["channel_info", BOTH, "member", []],
  ["who_can_see", BOTH, "member", []],
  ["list_roles", BOTH, "member", []],
  ["role_info", BOTH, "member", []],
  ["member_info", BOTH, "member", []],
  ["list_members", STAFF, "mod", []],
  ["read_messages", BOTH, "member", []],
  ["search_messages", STAFF, "mod", []],
  ["audit_log", STAFF, "mod", ["ViewAuditLog"]],
  ["list_cases", STAFF, "mod", []],
  ["server_stats", BOTH, "member", []],
  ["list_events", BOTH, "member", []],
  ["list_managed", STAFF, "mod", []],
  ["get_settings", STAFF, "admin", []],
  ["find_command", BOTH, "member", []],
  ["check_link", BOTH, "member", []],
  ["server_faq", BOTH, "member", []],
  ["staff_list", BOTH, "member", []],
  ["my_status", BOTH, "member", []],
  ["permissions_view", STAFF, "mod", []],
  ["list_server_items", BOTH, "member", []],
  ["recent_actions", STAFF, "mod", []],
  ["voice_overview", BOTH, "member", []],
  ["my_reminders", BOTH, "member", []],
  ["my_memory", BOTH, "member", []],
  ["server_facts", STAFF, "admin", ["ManageGuild"]],
];
const SELF = ["my_reminders", "my_memory", "server_facts"];

describe("the read tools", () => {
  it("are the 28 of the design, with their modes, ranks and permissions", () => {
    expect(READ_TOOLS.map((tool) => [tool.name, [...tool.modes], tool.minRank, [...tool.askerPerms]])).toEqual(TABLE);
    for (const tool of READ_TOOLS) {
      expect(tool.risk, tool.name).toBe(SELF.includes(tool.name) ? "low" : "read");
      expect(tool.group, tool.name).toMatch(/^(?:lookup|knowledge)$/);
      if (SELF.includes(tool.name)) for (const part of ["prepareUndo", "undo"] as const) expect(tool[part], `${tool.name}.${part}`).toBeTypeOf("function");
    }
    expect(toolNamed("my_reminders")).toMatchObject({ strict: true, targetRule: "self_only", commands: [] });
    expect(toolNamed("my_memory")).toMatchObject({ strict: true, targetRule: "self_only", commands: [] });
    expect(toolNamed("audit_log").botPerms).toEqual(["ViewAuditLog"]);
  });

  it.each(READ_TOOLS.map((tool) => [tool.name, tool] as const))("%s passes validateToolDefinition and refuses an unknown key", (_name, tool) => {
    expect(validateToolDefinition(tool)).toEqual([]);
    const sample = Object.fromEntries(Object.entries(tool.inputSchema.properties).map(([key, prop]) => [key, "enum" in prop && prop.enum ? prop.enum[0] : prop.type === "integer" ? 1 : prop.type === "boolean" ? false : "x"]));
    expect(tool.input.safeParse(sample).success).toBe(true);
    const odd = tool.input.safeParse({ ...sample, extra: 1 });
    expect(odd.success).toBe(false);
  });

  it("says in my_memory that guesses about private traits are never saved", () => {
    expect(toolNamed("my_memory").description).toMatch(/never your own guesses about anyone's age, gender, location, health or other private traits/);
  });
});

/** every lookup with the inputs that make it say the most; the asker's own ids are filled in */
function calls(world: ReadWorld): Array<[string, JsonValue]> {
  const { members, channels, roles, places } = world;
  const items = ["invites", "webhooks", "automod_rules", "bans", "emojis", "stickers"].map((kind): [string, JsonValue] => ["list_server_items", { kind, query: "" }]);
  const managed = ["feeds", "tags", "auto_responses", "scheduled_posts", "stickies", "giveaways", "reminders", "temp_roles", "quarantines", "open_tickets", "autopublish", "auto_threads"].map((kind): [string, JsonValue] => ["list_managed", { kind }]);
  const settings = ["summary", "moderation", "protections", "community", "features", "modules", "economy", "levels", "word_lists", "ai"].map((section): [string, JsonValue] => ["get_settings", { section }]);
  const targets = [channels.general, channels.voice, channels.category, places.vipOnly, places.lair, places.obfuscated, places.tempRoom, places.lairRoom, places.ticketCategory, places.ticket, places.gossip, places.whisper, places.lairThread];
  return [
    ["server_overview", {}],
    ["list_channels", { category: "", kind: "any" }],
    ["list_channels", { category: "", kind: "category" }],
    ["who_can_see", { subject: "", place: "" }],
    ["who_can_see", { subject: `<@${members.vip.id}>`, place: "" }],
    ["who_can_see", { subject: "everyone", place: "" }],
    ...targets.flatMap((channel): Array<[string, JsonValue]> => [
      ["channel_info", { channel: `<#${channel.id}>` }],
      ["channel_info", { channel: channel.name }],
      ["who_can_see", { subject: "", place: `<#${channel.id}>` }],
      ["who_can_see", { subject: "everyone", place: `<#${channel.id}>` }],
      ["list_channels", { category: `<#${channel.id}>`, kind: "any" }],
      ["voice_overview", { channel: `<#${channel.id}>` }],
      ["read_messages", { channel: `<#${channel.id}>`, limit: 20, before: "", author: "" }],
      ["search_messages", { query: "walnut", channel: `<#${channel.id}>`, author: "", has: "any", days: 0 }],
      ["permissions_view", { subject: `<@${members.vip.id}>`, channel: `<#${channel.id}>` }],
      ["audit_log", { action: "any", user: "", target: `<#${channel.id}>`, limit: 10 }],
    ]),
    ["list_roles", { query: "" }],
    ["role_info", { role: `<@&${roles.vip.id}>` }],
    ["member_info", { member: `<@${members.vip.id}>` }],
    ["member_info", { member: `<@${members.member.id}>` }],
    ["member_info", { member: `<@${members.boss.id}>` }],
    ["list_members", { filter: "in_voice", value: "", limit: 100 }],
    ["list_members", { filter: "has_role", value: `<@&${roles.vip.id}>`, limit: 100 }],
    ["search_messages", { query: "walnut", channel: "", author: "", has: "any", days: 7 }],
    ["audit_log", { action: "any", user: "", target: "", limit: 50 }],
    ["list_cases", { member: "", type: "any", limit: 25 }],
    ["server_stats", { days: 7 }],
    ["list_events", { include_past: true }],
    ["find_command", { query: "check my balance" }],
    ["check_link", { url: "https://example.org/" }],
    ["server_faq", { query: "rules" }],
    ["staff_list", {}],
    ["my_status", {}],
    ["permissions_view", { subject: `<@${members.vip.id}>`, channel: "" }],
    ["recent_actions", { scope: "server", hours: 24, requester: "" }],
    ["voice_overview", { channel: "" }],
    ["my_reminders", { action: "list", text: "", when: "", minutes: 0, id: 0 }],
    ["my_memory", { action: "list", text: "", id: 0 }],
    ["server_facts", { action: "list", text: "", audience: "staff", id: 0 }],
    ...items,
    ...managed,
    ...settings,
  ];
}

/** what a call gives back: its outcome, or the refusal the model reads */
async function answers(world: ReadWorld, member: GuildMember, replyVisibility: "public" | "private"): Promise<Array<{ name: string; input: JsonValue; outcome: ToolOutcome | null; text: string }>> {
  const ctx = await contextFor(world, member, { replyVisibility });
  const out = [];
  for (const [name, input] of calls(world)) {
    // the read slots are for pacing, which this test isn't about
    resetBatchStateForTests();
    const tool = toolNamed(name);
    const ready = await prepareCall(tool, input, ctx);
    let outcome: ToolOutcome | null = null;
    let text = ready.ok ? "" : `${ready.error} ${JSON.stringify(ready.candidates)}`;
    if (ready.ok) {
      try {
        outcome = await tool.execute(ready.prepared, ctx);
        text = everything(outcome);
      } catch (err) {
        expect((err as Error).name, `${name} ${JSON.stringify(input)}: ${(err as Error).stack}`).toBe("ToolRefusal");
        text = (err as Error).message;
      }
    }
    out.push({ name, input, outcome, text });
  }
  return out;
}

describe("whatever is asked, through every tool", () => {
  const askers = ["member", "vip", "mod", "admin", "owner"] as const;

  it.each(askers)("a %s reads names, titles and reasons only as untrusted text, and every named place is a source", async (who) => {
    const world = createReadWorld();
    let ran = 0;
    const untrusted: string[] = [];
    for (const { name, input, outcome } of await answers(world, world.members[who], "private")) {
      if (!outcome) continue;
      ran++;
      expectClean(outcome);
      expectSources(world, outcome);
      const about = `${name} ${JSON.stringify(input)}`;
      expect(everything(outcome), about).not.toContain("___hidden___");
      expect(everything(outcome), about).not.toContain(world.places.obfuscated.id);
      expect(everything(outcome), about).not.toContain(HOOK_TOKEN);
      expect(everything(outcome), about).not.toContain("api/webhooks");
      for (const block of outcome.untrusted ?? []) expect(block.text.length, about).toBeLessThanOrEqual(UNTRUSTED_MAX);
      expect(outcome.summary.length, about).toBeGreaterThan(0);
      untrusted.push(untrustedText(outcome));
    }
    // the fixture's words do come through somewhere, so their absence above means something
    if (who === "owner") for (const [what, said] of Object.entries(SAID)) expect(untrusted.some((text) => text.includes(said)), what).toBe(true);
    expect(ran).toBeGreaterThan(who === "member" || who === "vip" ? 25 : 70);
  }, 20_000);

  it("a member learns nothing about places they can't open, and gets the same answer as for a place that doesn't exist", async () => {
    const world = createReadWorld();
    const { places, channels, members } = world;
    const secret = [places.vipOnly, places.lair, places.whisper, places.lairThread, places.lairRoom, places.ticketCategory, channels.staff, channels.vault, channels.log];
    for (const { name, input, text } of await answers(world, members.member, "private")) {
      for (const place of secret) {
        const asked = JSON.stringify(input);
        const about = `${name} ${asked}: ${text}`;
        expect(text.includes(`"name":"${place.name}"`), about).toBe(false);
        expect(text.includes(place.id), about).toBe(false);
      }
      expect(text, name).not.toMatch(/doom|lair|vip-only|whisper|mod-log|Champagne|psst/i);
    }
    const ctx = await contextFor(world, members.member);
    for (const place of secret) {
      const hidden = await prepareAndRun("channel_info", { channel: `<#${place.id}>` }, ctx);
      const missing = await prepareAndRun("channel_info", { channel: "<#123456789012345678>" }, ctx);
      expect(hidden).toBe(missing);
    }
  }, 20_000);

  it("staff below Administrator learn nothing about what is hidden from them; the owner gets the answer", async () => {
    const world = createReadWorld();
    const { places, channels, members } = world;
    // every permission a lookup asks for, but not Manage Threads, which would open every private thread to them
    world.home.setPerms(world.roles.mod.id, ["ViewAuditLog", "ManageGuild", "ManageWebhooks", "BanMembers"]);
    const hidden = [places.lair, places.lairThread, places.lairRoom, places.whisper, channels.vault];
    const seen = await answers(world, members.mod, "private");
    for (const { name, input, text } of seen) {
      const asked = JSON.stringify(input);
      for (const place of hidden) {
        expect(text.includes(`"name":"${place.name}"`), `${name} ${asked}: ${text}`).toBe(false);
        expect(text.includes(place.id), `${name} ${asked}: ${text}`).toBe(false);
      }
      expect(text, name).not.toMatch(/doom|lair|vault|whisper|psst/i);
    }
    const mine = await answers(world, members.owner, "private");
    const about = (name: string, asked: string) => mine.find((row) => row.name === name && JSON.stringify(row.input).includes(asked))!.text;
    expect(about("channel_info", `<#${places.lair.id}>`)).toContain(places.lair.id);
    expect(about("read_messages", `<#${places.lair.id}>`)).toContain("doom at dawn");
    expect(about("list_managed", "stickies")).toContain("doom sticky");
    expect(about("list_events", "include_past")).toContain("Doom Gathering");
    expect(about("read_messages", `<#${places.whisper.id}>`)).toContain("psst");
  }, 20_000);
});

async function prepareAndRun(name: string, input: JsonValue, ctx: Awaited<ReturnType<typeof contextFor>>): Promise<string> {
  const ready = await prepareCall(toolNamed(name), input, ctx);
  if (!ready.ok) return ready.error;
  try {
    return trustedText(await toolNamed(name).execute(ready.prepared, ctx));
  } catch (err) {
    return (err as Error).message;
  }
}
