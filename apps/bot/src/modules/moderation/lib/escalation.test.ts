import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { modCases } from "@knox/db";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { tableDb, type TableDb } from "../../../lib/agent/tools/members/testing/table-db.js";
import { applyWarnEscalation } from "./escalation.js";

let w: World;
let tables: TableDb;
let next: number;

beforeEach(() => {
  w = createWorld();
  tables = tableDb();
  w.client.db = tables.db;
  next = 1;
  Object.assign(w.settings.moderation, { warnEscalation: true, warnWindowDays: 7, warnMuteAt: 3, warnMuteMinutes: 10, warnKickAt: 4, warnBanAt: 5 });
});
afterEach(() => {
  w.settings.moderation.warnEscalation = false;
});

const warn = (over: Record<string, unknown> = {}) =>
  tables.add(modCases, { guildId: w.guild.id, caseNumber: next++, type: "warn", targetId: w.members.member.id, moderatorId: w.members.mod.id, reason: "x", ...over });
const escalate = () => applyWarnEscalation(w.client, w.guild, w.members.member, w.settings);

describe("applyWarnEscalation", () => {
  it("acts at exactly the threshold, as it always did", async () => {
    warn();
    warn();
    expect(await escalate()).toBeNull();
    warn();
    expect(await escalate()).toBe("· auto-muted for 10 min (3 warns)");
    expect(w.members.member.isCommunicationDisabled()).toBe(true);
    warn();
    expect(await escalate()).toBe("· auto-kicked (4 warns)");
    expect(w.guild.members.cache.has(w.members.member.id)).toBe(false);
  });

  it("doesn't count a voided warn", async () => {
    warn();
    warn({ active: false });
    warn();
    expect(await escalate()).toBeNull();
    expect(w.members.member.isCommunicationDisabled()).toBe(false);
    warn();
    expect(await escalate()).toContain("auto-muted");
  });

  it("counts only this member's warns inside the window", async () => {
    warn();
    warn({ createdAt: new Date(Date.now() - 8 * 86_400_000) });
    warn({ targetId: w.members.vip.id });
    warn({ type: "mute" });
    warn({ guildId: w.away.guild.id });
    warn();
    expect(await escalate()).toBeNull();
  });

  it("does nothing when it is switched off, and leaves protected roles alone", async () => {
    for (let i = 0; i < 3; i++) warn();
    w.settings.features.protectedRoleIds = [w.roles.member.id];
    expect(await escalate()).toContain("protected role");
    w.settings.moderation.warnEscalation = false;
    expect(await escalate()).toBeNull();
    expect(w.members.member.isCommunicationDisabled()).toBe(false);
  });
});
