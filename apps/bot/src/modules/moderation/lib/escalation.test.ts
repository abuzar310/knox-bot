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
const escalate = (auditTag?: string) => applyWarnEscalation(w.client, w.guild, w.members.member, w.settings, auditTag);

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

  it("starts the audit-log reason with a tag when it is given one, and only that", async () => {
    const plain = (count: number) => `Auto: reached ${count} warns in 7 days`;
    const steps = [["PATCH", /\/members\//], ["DELETE", /\/members\//], ["PUT", /\/bans\//]] as const;
    for (const tag of [undefined, "ZARU AI · 1 · t:2"]) {
      w = createWorld();
      Object.assign(w.settings.moderation, { warnEscalation: true, warnWindowDays: 7, warnMuteAt: 1, warnMuteMinutes: 10, warnKickAt: 2, warnBanAt: 3 });
      tables = tableDb();
      w.client.db = tables.db;
      for (const [i, [method, route]] of steps.entries()) {
        const { member } = w.members;
        if (!w.guild.members.cache.has(member.id)) w.home.addMember({ id: member.id, username: "back" });
        warn();
        await applyWarnEscalation(w.client, w.guild, w.guild.members.cache.get(member.id)!, w.settings, tag);
        expect(w.rest.writes(route).filter((c) => c.method === method).at(-1)?.reason, method).toBe(tag ? `${tag} · ${plain(i + 1)}` : plain(i + 1));
      }
      // the member and the case get the plain reason
      expect(w.discord.dmsTo(w.members.member.id).map((dm) => dm.content.split("Reason: ")[1])).toEqual([1, 2, 3].map(plain));
      expect(tables.rows(modCases).filter((c) => c.type !== "warn").map((c) => c.reason)).toEqual([1, 2, 3].map(plain));
    }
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
