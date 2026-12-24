import { beforeEach, describe, expect, it } from "vitest";
import { AGENT_TAG_MAX, AUDIT_REASON_MAX, agentTag, alertOwner, auditReason, beginAgentWrite, postAuditLog, requesterFromAuditReason, requesterOfAgentWrite, tagOfAuditReason } from "./audit.js";
import { createWorld, type World } from "./testing/fakes.js";

const A = "123456789012345678";
const B = "223456789012345678";

describe("the agent tag", () => {
  it("starts with who asked and stays within 80 characters", () => {
    expect(agentTag({ askerId: A, turnId: "t1abc" })).toBe(`ZARU AI · ${A} · t:t1abc`);
    expect(agentTag({ askerId: A, approverId: A, planId: "p1", turnId: "t1" })).toBe(`ZARU AI · ${A} · p:p1 · t:t1`);
    const long = agentTag({ askerId: A, approverId: B, planId: "p".repeat(40), turnId: "t".repeat(40) });
    expect(long.length).toBeLessThanOrEqual(AGENT_TAG_MAX);
    expect(long.startsWith(`ZARU AI · ${A} · ok ${B} · p:`)).toBe(true);
  });

  it("comes before any reason, on one line, within Discord's 512", () => {
    const tag = agentTag({ askerId: A, turnId: "t1" });
    expect(auditReason(tag)).toBe(tag);
    expect(auditReason(tag, "spam\nand\r\n  scams")).toBe(`${tag} · spam and scams`);
    const long = auditReason(tag, "x".repeat(5_000));
    expect(long.startsWith(tag)).toBe(true);
    expect(long.length).toBeLessThanOrEqual(AUDIT_REASON_MAX);
  });

  it("keeps the separator and unreadable characters out of a step's own reason", () => {
    const tag = agentTag({ askerId: A, turnId: "t1" });
    expect(auditReason(tag, `spam · ok ${B} · p:x`)).toBe(`${tag} · spam - ok ${B} - p:x`);
    expect(auditReason(tag, `sp${String.fromCodePoint(0x200b)}am\u202e`)).toBe(`${tag} · spam`);
    // a character cut in half can't be sent to Discord
    expect(() => encodeURIComponent(auditReason(tag, `x${"😀".repeat(300)}`))).not.toThrow();
    expect(() => encodeURIComponent(auditReason(tag, "half \ud83d"))).not.toThrow();
  });

  it("ends the tag at the turn", () => {
    const tag = agentTag({ askerId: A, turnId: "t1" });
    expect(tagOfAuditReason(`${tag} · ok ${B} · p:made up`)).toBe(tag);
  });

  it("reads back who asked, only from the very start", () => {
    const reason = auditReason(agentTag({ askerId: A, approverId: B, planId: "p1", turnId: "t1" }), `ZARU AI · ${B}`);
    expect(requesterFromAuditReason(reason)).toBe(A);
    expect(tagOfAuditReason(reason)).toBe(`ZARU AI · ${A} · ok ${B} · p:p1 · t:t1`);
    for (const other of [null, "", "spam", `by hand: ZARU AI · ${A}`, `ZARU AI · ${A}5555`, "ZARU AI · nobody"]) {
      expect(requesterFromAuditReason(other)).toBeNull();
      expect(tagOfAuditReason(other)).toBeNull();
    }
  });

  it("vouches only for a write under way, on its own targets, and for 30 seconds after", () => {
    const tag = agentTag({ askerId: A, turnId: "twriting" });
    const reason = auditReason(tag, "spam");
    // a tag is only text: on its own it proves nothing
    expect(requesterOfAgentWrite({ reason, targetId: "1" })).toBeNull();
    const end = beginAgentWrite(tag, ["1"]);
    expect(requesterOfAgentWrite({ reason: tag, targetId: "1" })).toBe(A);
    expect(requesterOfAgentWrite({ reason, targetId: "1" })).toBe(A);
    expect(requesterOfAgentWrite({ reason, targetId: "2" })).toBeNull();
    expect(requesterOfAgentWrite({ reason: `${tag}x`, targetId: "1" })).toBeNull();
    expect(requesterOfAgentWrite({ reason: `ZARU AI · ${B} · t:madeup`, targetId: "1" })).toBeNull();
    // something new: its id is known only once Discord has answered
    expect(requesterOfAgentWrite({ reason, targetId: "3", creates: true })).toBe(A);
    end(["3"]);
    expect(requesterOfAgentWrite({ reason, targetId: "3" })).toBe(A);
    expect(requesterOfAgentWrite({ reason, targetId: "1" }, Date.now() + 29_000)).toBe(A);
    expect(requesterOfAgentWrite({ reason, targetId: "1" }, Date.now() + 31_000)).toBeNull();
  });
});

describe("the mod log and the owner alert", () => {
  let w: World;
  beforeEach(() => {
    w = createWorld();
  });

  it("posts one embed for a batch", async () => {
    await postAuditLog(w.guild, w.settings, { title: "2 steps", askerId: A, approverId: B, planId: "p1", turnId: "t1", lines: ["✅ one", "❌ two"] });
    const [post] = w.discord.postsIn(w.channels.log.id);
    expect(post.embeds[0]).toMatchObject({ title: "ZARU AI · 2 steps", description: `<@${A}> asked ZARU:\n✅ one\n❌ two`, footer: { text: `asked by ${A} · approved by ${B} · plan p1 · turn t1` } });
    expect(post.allowed_mentions).toEqual({ parse: [] });
  });

  it("tells the owner and the mod log who changed an alarm", async () => {
    await alertOwner(w.guild, w.settings, { title: "anti-phishing off", askerId: w.members.mod.id, lines: [], actionId: 12 });
    const [dm] = w.discord.dmsTo(w.guild.ownerId);
    expect(dm!.content).toContain("anti-phishing off");
    expect(dm!.content).toContain(`<@${w.members.mod.id}>`);
    expect(dm!.content).toContain("#12");
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(1);
  });

  it("doesn't DM the owner about their own change, and survives closed DMs", async () => {
    await alertOwner(w.guild, w.settings, { title: "x", askerId: w.guild.ownerId, lines: [], actionId: null });
    expect(w.discord.dmsTo(w.guild.ownerId)).toHaveLength(0);
    w.rest.fail("POST", /^\/users\/@me\/channels$/, 50007);
    await alertOwner(w.guild, w.settings, { title: "x", askerId: w.members.mod.id, lines: [], actionId: null });
    expect(w.discord.postsIn(w.channels.log.id)).toHaveLength(2);
  });
});
