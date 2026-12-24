import { beforeEach, describe, expect, it } from "vitest";
import { modCases } from "@knox/db";
import { createWorld, discordError, type World } from "../../../lib/agent/testing/fakes.js";
import { tableDb, type TableDb } from "../../../lib/agent/tools/members/testing/table-db.js";
import { softbanMember } from "./softban.js";

let w: World;
let tables: TableDb;
beforeEach(() => {
  w = createWorld();
  tables = tableDb();
  w.client.db = tables.db;
});

const softban = () => softbanMember(tables.db, w.members.member, { moderator: w.members.mod.user, reason: "spam", deleteDays: 2, settings: w.settings, auditReason: "tag · spam", retryMs: 1 });
const isBanned = () => w.home.raw.bans.has(w.members.member.id);
const logged = () => w.discord.postsIn(w.channels.log.id).map((post) => JSON.stringify(post.embeds));
const unbans = () => w.rest.calls.filter((call) => call.method === "DELETE" && /\/bans\/\d+$/.test(call.route));

describe("a softban", () => {
  it("tells them first, bans with their messages, lifts the ban and leaves a kick on record", async () => {
    let told = 0;
    w.rest.on("PUT", /\/bans\/\d+$/, () => {
      told = w.discord.dmsTo(w.members.member.id).length;
      w.home.raw.bans.set(w.members.member.id, {});
    });
    expect(await softban()).toEqual({ caseNumber: 1, lifted: true });
    expect(told).toBe(1);
    expect(isBanned()).toBe(false);
    const ban = w.rest.find("PUT", /\/bans\//)!;
    expect(ban).toMatchObject({ body: { delete_message_seconds: 2 * 86_400 }, reason: "tag · spam" });
    expect(unbans()[0]!.reason).toBe("tag · spam");
    expect(tables.rows(modCases)).toMatchObject([{ type: "kick", active: false, durationMs: null, targetId: w.members.member.id, moderatorId: w.members.mod.id, reason: "spam" }]);
    expect(logged()[0]).toContain("messages of the last 2d deleted");
  });

  it("leaves no case behind when Discord refuses the ban", async () => {
    w.rest.fail("PUT", /\/bans\/\d+$/, 50013);
    await expect(softban()).rejects.toThrow();
    expect(tables.rows(modCases)).toEqual([]);
    expect(logged()).toEqual([]);
  });

  it("tries the unban twice", async () => {
    let tries = 0;
    w.rest.on("DELETE", /\/bans\/\d+$/, () => {
      if (++tries === 1) throw discordError(0, "timeout");
      w.home.raw.bans.delete(w.members.member.id);
    });
    expect(await softban()).toEqual({ caseNumber: 1, lifted: true });
  });

  it("a ban that can't be lifted keeps a case that ends by itself, and the log says what to do", async () => {
    w.rest.fail("DELETE", /\/bans\/\d+$/, 0);
    expect(await softban()).toEqual({ caseNumber: 1, lifted: false });
    expect(unbans()).toHaveLength(2);
    // what the job behind /tempban looks for
    expect(tables.rows(modCases)).toMatchObject([{ type: "ban", active: true, durationMs: 60_000 }]);
    expect(logged()[0]).toContain(`/unban ${w.members.member.id}`);
  });
});
