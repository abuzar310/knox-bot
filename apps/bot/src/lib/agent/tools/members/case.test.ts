import type { ChatInputCommandInteraction } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modCases } from "@knox/db";
import { caseCommand } from "../../../../modules/moderation/commands/case.js";
import { handleModYesNo } from "../../../../modules/moderation/lib/yes-no.js";
import type { ModuleContext } from "../../../../types.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import type { PlanRecord } from "../../types.js";
import { approvalCard } from "../../ui/cards.js";
import { warnState } from "../read/common.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

vi.mock("./index.js", async (original) => {
  const real = await original<typeof import("./index.js")>();
  return { ...real, MEMBER_TOOLS: [...real.MEMBER_TOOLS, ...(await import("./case.js")).CASE_TOOLS] };
});

let w: ToolWorld;
beforeEach(() => void (w = toolWorld()));
afterEach(() => clearAgentRuntimeForTests());

type CaseRow = typeof modCases.$inferInsert;
const add = (number: number, over: Partial<CaseRow> = {}) =>
  w.tables.add(modCases, { guildId: w.guild.id, caseNumber: number, type: "warn", targetId: w.members.member.id, moderatorId: w.members.mod.id, reason: "spam", active: true, ...over });
const row = (number: number) => w.tables.rows(modCases).find((one) => one.caseNumber === number)!;
const act = (action: string, text = "", number = 41) => ({ case: number, action, text });
const logs = () => w.discord.postsIn(w.channels.log.id).map((post) => post.embeds[0]);

describe("manage_case", () => {
  it("changes a reason at once, with a new line in the log and an Undo", async () => {
    add(41);
    const ran = await w.run("manage_case", act("edit_reason", "posting scam links"), w.members.mod);
    expect(ran).toMatchObject({ ok: true, undoable: true, line: "✅ changed the reason on case #41" });
    expect(row(41).reason).toBe("posting scam links");
    expect(logs()).toMatchObject([{ title: "Case edited", description: expect.stringContaining("case #41 to: posting scam links") }]);
    expect(ran.row!.targetIds).toEqual(["case:41"]);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(row(41).reason).toBe("spam");
  });

  it("sets evidence, and Undo leaves the case without any again", async () => {
    add(41);
    const link = `https://discord.com/channels/1/2/3 ${"x ".repeat(400)}`.trim();
    const ran = await w.run("manage_case", act("set_evidence", link), w.members.mod);
    expect(row(41).evidence).toBe(link);
    const again = await w.run("manage_case", act("set_evidence", "second"), w.members.mod);
    expect(again.outcome!.summary).toBe("replaced the evidence on case #41");
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("Someone changed case #41 since");
    await w.undo(again, w.members.mod);
    await w.undo(ran, w.members.mod);
    expect(row(41).evidence).toBeNull();
  });

  it("the card counts the whole text and names where a link leads that it has no room for", async () => {
    add(41);
    const words = `${"seen in voice. ".repeat(24)}https://second.example/proof`;
    for (const action of ["edit_reason", "set_evidence", "void"]) {
      const { prepared } = await w.prepare("manage_case", act(action, words), w.members.mod);
      expect(prepared.text).toBe(words);
      expect(prepared.summary).not.toContain("voice");
      const card = approvalCard({ id: "p1", requesterId: w.members.mod.id, steps: [{ step: 1, tool: "manage_case", rawInput: {}, prepared, why: "risk" }], taintSources: [], expiresAt: new Date() } as unknown as PlanRecord, {});
      expect(card.embed.data.description).toContain(`posts this text (the first 300 of ${words.length} characters)`);
      expect(card.embed.data.description).toContain("The part not shown links to second.example");
    }
    expect((await w.prepare("manage_case", act("void"), w.members.mod)).prepared.text).toBeUndefined();
  });

  it("only for cases that are here, about someone else, and one's own or with Manage Server", async () => {
    expect(await w.refusal("manage_case", act("void"), w.members.mod)).toBe("There is no case #41 here.");
    add(41, { guildId: w.away.guild.id });
    expect(await w.refusal("manage_case", act("void"), w.members.mod)).toBe("There is no case #41 here.");
    add(42, { targetId: w.members.mod.id, moderatorId: w.members.mod.id });
    expect(await w.refusal("manage_case", act("edit_reason", "x", 42), w.members.mod)).toContain("Case #42 is about you");
    add(43, { moderatorId: w.members.mod2.id });
    expect(await w.refusal("manage_case", act("void", "", 43), w.members.mod)).toBe("Only the moderator who acted, or someone who manages the server, can void this case.");
    expect((await w.prepare("manage_case", act("void", "", 43), w.members.admin)).prepared.risk).toBe("confirm");
    add(44, { moderatorId: w.me.id });
    expect(await w.refusal("manage_case", act("edit_reason", "x", 44), w.members.mod)).toContain("ZARU acted on this one");
  });

  it("takes 1 to 500 characters for a reason and 1,000 for evidence", async () => {
    add(41);
    for (const [action, max] of [["edit_reason", 500], ["set_evidence", 1_000]] as const) {
      expect(await w.refusalCode("manage_case", act(action, "  "), w.members.mod)).toBe("invalid");
      expect(await w.refusal("manage_case", act(action, "x".repeat(max + 1)), w.members.mod)).toContain(`takes ${max}`);
      expect((await w.prepare("manage_case", act(action, "x".repeat(max)), w.members.mod)).prepared.risk).toBe("low");
    }
  });

  it("the void mark is neither written nor changed by hand", async () => {
    add(41);
    expect(await w.refusal("manage_case", act("edit_reason", " [VOID by 1 2026-01-01] fine"), w.members.mod)).toContain("use void for a mistaken warn");
    await w.run("manage_case", act("void"), w.members.mod);
    expect(await w.refusal("manage_case", act("edit_reason", "other"), w.members.mod)).toBe("This warn was voided, so its reason stays as it is.");
  });

  it("needs Moderate Members and no /safety rule against /case", async () => {
    add(41);
    w.home.override("case", "deny", { roleId: w.roles.mod.id });
    expect(await w.refusal("manage_case", act("void"), w.members.mod)).toContain("case");
  });
});

describe("voiding a warn", () => {
  it("waits for a card with the reason and what it doesn't lift, then it counts no more and shows as void", async () => {
    add(41);
    add(42, { type: "mute", durationMs: 3_600_000 });
    const step = await w.prepare("manage_case", act("void", "wrong person"), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true }, warnings: ["🧾 case #41: spam", "Voiding doesn't lift case #42"] });
    const ran = await w.approve(step);
    expect(ran.line).toBe("✅ voided case #41; it no longer counts and still shows as void");
    expect(row(41)).toMatchObject({ active: false, reason: expect.stringMatching(new RegExp(`^\\[void by ${w.members.mod.id} [\\d-]+\\] spam$`)) });
    expect(warnState(row(41) as never)).toBe("voided");
    expect(logs().at(-1)).toMatchObject({ title: "Case voided", description: expect.stringContaining("wrong person") });
  });

  it("says nothing of a timeout that ran out", async () => {
    add(41);
    add(42, { type: "mute", durationMs: 1_000, createdAt: new Date(Date.now() - 60_000) });
    expect((await w.prepare("manage_case", act("void"), w.members.mod)).prepared.warnings).toHaveLength(1);
  });

  it("only a warn that counts, of someone below the asker or who left", async () => {
    add(41, { type: "ban" });
    expect(await w.refusal("manage_case", act("void"), w.members.mod)).toContain("A ban ends with an unban");
    add(42, { active: false });
    expect(await w.refusal("manage_case", act("void", "", 42), w.members.mod)).toContain("filter's own note");
    add(43, { active: false, reason: "[void by 1 2026-01-01] spam" });
    expect(await w.refusal("manage_case", act("void", "", 43), w.members.mod)).toBe("This warn was voided already.");
    add(44, { targetId: w.members.mod2.id });
    expect(await w.refusalCode("manage_case", act("void", "", 44), w.members.mod)).toBe("hierarchy");
    add(45, { targetId: "123456789012345678" });
    expect((await w.prepare("manage_case", act("void", "", 45), w.members.mod)).prepared.risk).toBe("confirm");
  });

  it("Undo waits for a card, counts as a punishment and brings a long reason back to the letter", async () => {
    const reason = "y".repeat(1_000);
    add(41, { reason });
    const ran = await w.run("manage_case", act("void"), w.members.mod);
    expect(row(41).reason).toHaveLength(1_000);
    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, risk: "confirm", prepared: { velocity: [{ kind: "punish" }], effect: { punishes: true, restores: true } } });
    expect(row(41)).toMatchObject({ active: true, reason });
  });

  it("Undo is refused for a case about whoever presses it, for a protected member, and after a change", async () => {
    add(41);
    const ran = await w.run("manage_case", act("void"), w.members.mod);
    w.settings.features.protectedRoleIds = [w.roles.member.id];
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("protected role");
    w.settings.features.protectedRoleIds = [];
    row(41).targetId = w.members.admin.id;
    expect(await w.undoRefusal(ran, w.members.admin)).toContain("is about you");
    row(41).targetId = w.members.member.id;
    row(41).reason += "!";
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("Someone changed case #41 since");
  });
});

describe("/case", () => {
  const run = async (sub: string, options: Record<string, string | number>, who = w.members.mod) => {
    const said: any[] = [];
    const reply = async (body: any) => void said.push(body);
    await caseCommand.execute(
      {
        guild: w.guild,
        user: who.user,
        memberPermissions: who.permissions,
        options: { getSubcommand: () => sub, getInteger: (name: string) => options[name], getString: (name: string) => options[name] },
        reply,
      } as unknown as ChatInputCommandInteraction,
      { client: w.client, settings: w.settings } as unknown as ModuleContext,
    );
    return said;
  };
  const press = async (said: any[], who = w.members.mod) => {
    const answers: any[] = [];
    const customId = said[0].components[0].toJSON().components[0].custom_id;
    await handleModYesNo({ customId, user: who.user, message: { id: "1", channelId: "2" }, deferUpdate: async () => undefined, editReply: async (body: any) => void answers.push(body), reply: async (body: any) => void answers.push(body) } as never);
    return answers;
  };

  it("void asks first, then marks the warn and logs why", async () => {
    add(41);
    const said = await run("void", { number: 41, why: "wrong person" });
    expect(said[0].embeds[0].data.description).toContain("Void the warning of case #41?");
    expect(JSON.stringify(said)).not.toContain("spam");
    expect(row(41).active).toBe(true);
    expect((await press(said))[0].content).toBe("Case #41 is void: it no longer counts.");
    expect(warnState(row(41) as never)).toBe("voided");
    expect(logs().at(-1)).toMatchObject({ title: "Case voided", description: expect.stringContaining("wrong person") });
  });

  it("void refuses what the tool refuses, also when it changed while the question waited", async () => {
    add(41, { targetId: w.members.mod.id });
    add(42, { moderatorId: w.members.mod2.id });
    add(43, { type: "ban" });
    add(44, { targetId: w.members.mod2.id });
    for (const [number, why] of [[40, "not found"], [41, "about you"], [42, "Only the moderator who acted"], [43, "Only a warn"], [44, "equal or higher role"]] as const) {
      const [answer] = await run("void", { number, why: "x" });
      expect(answer).toMatchObject({ ephemeral: true, content: expect.stringContaining(why) });
    }
    add(45);
    const said = await run("void", { number: 45, why: "x" });
    row(45).active = false;
    expect((await press(said))[0].content).toContain("filter's own note");
  });

  it("void works for someone who left, and only Discord can say that they did", async () => {
    add(41);
    w.home.removeMember(w.members.member.id);
    const route = new RegExp(`/members/${w.members.member.id}$`);
    w.rest.fail("GET", route, 0);
    expect(await run("void", { number: 41, why: "x" })).toEqual([{ content: "I couldn't check that member right now; try again in a moment.", ephemeral: true }]);
    w.rest.fail("GET", route, 10007);
    expect((await press(await run("void", { number: 41, why: "x" })))[0].content).toBe("Case #41 is void: it no longer counts.");
  });

  it("edit keeps its answer and log line, and leaves the void mark alone", async () => {
    add(41);
    expect(await run("edit", { number: 41, reason: "posting scam links" })).toEqual([{ content: "Case #41: reason updated.", ephemeral: true }]);
    expect(logs()).toMatchObject([{ title: "Case edited" }]);
    expect((await run("edit", { number: 41, reason: "[void by me]" }))[0].content).toContain("use void for a mistaken warn");
    add(42, { active: false, reason: "[void by 1 2026-01-01] spam" });
    expect((await run("edit", { number: 42, reason: "other" }))[0].content).toContain("stays as it is");
  });
});
