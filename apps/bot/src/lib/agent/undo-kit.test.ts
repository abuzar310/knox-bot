import { modCases } from "@knox/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { changedSince, driftFields, fieldUndo, requireNoNewerAction, restoreOverwrites, sameJson, snapshotOverwrites, type FieldUndoData } from "./undo-kit.js";
import { bits, contextFor, createWorld, type World } from "./testing/fakes.js";
import type { ActionRow, NewActionRow, ToolContext } from "./types.js";

let w: World;
let ctx: ToolContext;

beforeEach(async () => {
  w = createWorld();
  ctx = await contextFor(w, w.members.mod);
});

describe("fields", () => {
  const target = { kind: "channel" as const, id: "1", label: "#general" };

  it("compares JSON by value", () => {
    expect(sameJson({ a: [1, { b: null }], c: undefined }, { a: [1, { b: null }] })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 1, b: null })).toBe(false);
    expect(sameJson([1], { 0: 1 })).toBe(false);
  });

  it("restores what is still as ZARU left it and names what someone changed since", () => {
    const undo = fieldUndo("edit_channel", target, { slowmode: 0, topic: "old" }, { slowmode: 10, topic: "new" }, "put it back");
    expect(undo).toMatchObject({ tool: "edit_channel", fidelity: "full", summary: "put it back" });
    const data = undo.data as unknown as FieldUndoData;
    expect(driftFields({ slowmode: 10, topic: "new" }, data)).toEqual({ restore: { slowmode: 0, topic: "old" }, skipped: [] });
    expect(driftFields({ slowmode: 10, topic: "someone's" }, data)).toEqual({ restore: { slowmode: 0 }, skipped: ["topic"] });
  });
});

describe("overwrites", () => {
  it("restores exactly the touched entries and leaves ones edited since", async () => {
    const channel = w.channels.general;
    const { vip, member } = w.roles;
    w.home.setOverwrites(channel.id, [{ id: vip.id, allow: ["SendMessages"], deny: ["AddReactions"] }]);
    const ids = [w.guild.id, vip.id, member.id];
    const before = snapshotOverwrites(channel, ids);
    expect(before).toEqual([
      { id: w.guild.id, type: "role", absent: true },
      { id: vip.id, type: "role", allow: bits("SendMessages"), deny: bits("AddReactions") },
      { id: member.id, type: "role", absent: true },
    ]);
    w.home.setOverwrites(channel.id, [w.guild.id, vip.id, member.id].map((id) => ({ id, deny: ["SendMessages" as const] })));
    const after = snapshotOverwrites(channel, ids);
    // someone edits one of them
    w.home.setOverwrites(channel.id, [{ id: w.guild.id, deny: ["SendMessages"] }, { id: vip.id, deny: ["SendMessages"] }, { id: member.id, deny: ["SendMessages", "Connect"] }]);
    w.rest.clear();
    expect(await restoreOverwrites(channel, before, after, "why")).toEqual({ restored: 2, skipped: [member.id] });
    expect(snapshotOverwrites(channel, [w.guild.id, vip.id])).toEqual(before.slice(0, 2));
    expect(w.rest.writes()).toHaveLength(2);
    expect(w.rest.writes().every((c) => c.reason === "why")).toBe(true);
  });
});

describe("overwrites as Discord has them", () => {
  const allow = (...names: Parameters<typeof bits>) => ({ allow: bits(...names), deny: "0" });
  const deny = (...names: Parameters<typeof bits>) => ({ allow: "0", deny: bits(...names) });

  it("sees a change ZARU hasn't heard about yet, and counts one that is already back as done", async () => {
    const channel = w.channels.general;
    const { vip, member } = w.roles;
    const ids = [vip.id, member.id];
    const before = snapshotOverwrites(channel, ids);
    w.home.setOverwrites(channel.id, ids.map((id) => ({ id, deny: ["SendMessages" as const] })));
    const after = snapshotOverwrites(channel, ids);
    // Discord's side: someone gave VIP more, and took Member's entry off
    w.home.raw.channels.get(channel.id)!.permission_overwrites = [{ id: vip.id, type: 0, allow: bits("Connect"), deny: "0" }];
    expect(snapshotOverwrites(channel, ids)).toEqual(after);
    w.rest.clear();
    expect(await restoreOverwrites(channel, before, after, "why")).toEqual({ restored: 0, skipped: [vip.id] });
    expect(w.rest.writes()).toEqual([]);
  });

  it("puts back a permission this discord.js has no name for", async () => {
    const channel = w.channels.general;
    const { vip } = w.roles;
    w.home.setPerms(w.roles.zaru.id, ["Administrator"]);
    const before = [{ id: vip.id, type: "role" as const, allow: (1n << 60n).toString(), deny: bits("AddReactions") }];
    await restoreOverwrites(channel, before, snapshotOverwrites(channel, [vip.id]), "why");
    expect(w.rest.find("PUT", /\/permissions\//)!.body).toMatchObject({ allow: (1n << 60n).toString(), deny: bits("AddReactions") });
    expect(await restoreOverwrites(channel, [{ id: vip.id, type: "role", allow: "0", deny: "0" }], before, "why")).toEqual({ restored: 1, skipped: [] });
  });

  it("keeps sight of the channel until the last change", async () => {
    const channel = w.channels.general;
    const [everyone, zaru, me, vip] = [w.guild.id, w.roles.zaru.id, w.me.id, w.roles.vip.id];
    const open = [everyone, zaru, me, vip].map((id) => ({ id, type: id === me ? ("member" as const) : ("role" as const), absent: true as const }));
    const closed = [
      { id: everyone, type: "role" as const, ...deny("ViewChannel") },
      { id: zaru, type: "role" as const, ...allow("ViewChannel") },
      { id: me, type: "member" as const, ...allow("ViewChannel", "SendMessages") },
      { id: vip, type: "role" as const, ...allow("ViewChannel") },
    ];
    // both ways, whatever order the entries were recorded in
    for (const flip of [false, true]) {
      const order = <T,>(list: T[]) => (flip ? [...list].reverse() : list);
      expect(await restoreOverwrites(channel, order(closed), open, "close")).toEqual({ restored: 4, skipped: [] });
      expect(snapshotOverwrites(channel, closed.map((e) => e.id))).toEqual(closed);
      expect(await restoreOverwrites(channel, order(open), closed, "open")).toEqual({ restored: 4, skipped: [] });
      expect(channel.permissionOverwrites.cache.size).toBe(0);
    }
    // closed for ZARU too: its own way in goes last
    await restoreOverwrites(channel, closed, open, "close");
    const shut = [closed[0]!, ...open.slice(1)];
    expect((await restoreOverwrites(channel, shut, closed, "shut")).restored).toBe(3);
    expect(w.rest.writes(/\/permissions\//).at(-1)!.route).toBe(`/channels/${channel.id}/permissions/${me}`);
  });
});

describe("requireNoNewerAction", () => {
  const row = (over: Partial<NewActionRow> = {}): NewActionRow => ({
    guildId: w.guild.id, channelId: "1", turnId: null, planId: null, step: 1, tool: "x", requesterId: ctx.member.id, approverId: null, input: {}, summary: "x", risk: "low", status: "running",
    error: null, resultSummary: null, undo: null, auditReason: "", targetIds: ["77"], createdIds: [], ...over,
  });
  const act = async (over: Partial<NewActionRow> = {}): Promise<ActionRow> => {
    const id = await w.store.actions.record(row(over));
    await w.store.actions.finish(id, w.guild.id, { status: "done", error: null, resultSummary: null, undo: { tool: "x", data: null, summary: "", fidelity: "full" }, createdIds: [], snapshot: null });
    return (await w.store.actions.get(w.guild.id, id))!;
  };

  it("passes when nothing touched it since", async () => {
    const first = await act();
    await act({ targetIds: ["88"] });
    await requireNoNewerAction(ctx, first, ["77"]);
  });

  it("refuses after a newer action on the same target", async () => {
    const first = await act();
    const second = await act();
    await expect(requireNoNewerAction(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining(`#${second.id}`) });
  });

  it("ignores a newer action that was itself undone", async () => {
    const first = await act();
    const second = await act();
    await w.store.actions.claimUndo(w.guild.id, second.id, "u");
    await act({ undoesActionId: second.id });
    await w.store.actions.finishUndo(w.guild.id, second.id, true, "");
    await requireNoNewerAction(ctx, first, ["77"]);
  });

  it("refuses after a mod case by hand, but not the action's own case", async () => {
    const first = await act();
    const later = (ms: number, moderatorId: string) => [{ guildId: w.guild.id, caseNumber: 9, moderatorId, targetId: "77", createdAt: new Date(first.createdAt.getTime() + ms) }];
    w.db.rows.set(modCases, later(500, ctx.member.id));
    await requireNoNewerAction(ctx, first, ["77"]);
    w.db.rows.set(modCases, later(500, w.members.admin.id));
    await expect(requireNoNewerAction(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining("case #9") });
  });

  it("knows the cases of a newer step that was undone, and of its undo", async () => {
    const first = await act({ requesterId: w.members.mod.id });
    const second = await act({ requesterId: w.members.mod2.id });
    await w.store.actions.claimUndo(w.guild.id, second.id, "u");
    const undo = await act({ undoesActionId: second.id, requesterId: w.members.admin.id });
    await w.store.actions.finishUndo(w.guild.id, second.id, true, "");
    const made = (caseNumber: number, moderatorId: string, after: Date, ms: number, targetId = "77") => ({ guildId: w.guild.id, caseNumber, moderatorId, targetId, createdAt: new Date(after.getTime() + ms) });
    const theirs = [made(1, w.members.mod2.id, second.createdAt, 400), made(2, w.members.admin.id, undo.createdAt, 400)];
    w.db.rows.set(modCases, theirs);
    await requireNoNewerAction(ctx, first, ["77", "88"]);
    // the same people by hand: too late to be the step's own, or on someone the step didn't touch
    for (const byHand of [made(3, w.members.admin.id, undo.createdAt, 61_000), made(3, w.members.admin.id, undo.createdAt, 400, "88"), made(3, w.members.boss.id, undo.createdAt, 400)]) {
      w.db.rows.set(modCases, [...theirs, byHand]);
      await expect(requireNoNewerAction(ctx, first, ["77", "88"])).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining("case #3") });
    }
  });

  it("can be tried again after an undo that stopped half-way, by whoever tried it", async () => {
    const first = await act();
    const tried = await w.store.actions.record(row({ undoesActionId: first.id, requesterId: w.members.admin.id }));
    await w.store.actions.progress(tried, w.guild.id, ["77"]);
    await w.store.actions.finish(tried, w.guild.id, { status: "failed", error: "x", resultSummary: null, undo: null, createdIds: [], snapshot: null });
    const { createdAt } = (await w.store.actions.get(w.guild.id, tried))!;
    w.db.rows.set(modCases, [{ guildId: w.guild.id, caseNumber: 4, moderatorId: w.members.admin.id, targetId: "77", createdAt: new Date(createdAt.getTime() + 300) }]);
    await requireNoNewerAction(ctx, first, ["77"]);
  });

  it("refuses after a newer mass step that failed half-way", async () => {
    const first = await act();
    const second = await act();
    await w.store.actions.claimUndo(w.guild.id, second.id, "u");
    await w.store.actions.finishUndo(w.guild.id, second.id, true, "");
    const half = await w.store.actions.record(row({ targetIds: ["5"] }));
    await w.store.actions.progress(half, w.guild.id, ["77"]);
    await w.store.actions.finish(half, w.guild.id, { status: "failed", error: "x", resultSummary: null, undo: null, createdIds: [], snapshot: null });
    const undoOfSecond = await act({ undoesActionId: second.id });
    expect(undoOfSecond.id).toBeGreaterThan(half);
    await expect(requireNoNewerAction(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining(`#${half}`) });
  });

  it("refuses when it can't check", async () => {
    const first = await act();
    w.db.failing.on = true;
    await expect(requireNoNewerAction(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift" });
  });

  it("names the ones a newer step or case reached, for an undo that can leave them out", async () => {
    const first = await act({ targetIds: ["5", "1", "2", "3", "4"] });
    const members = ["1", "2", "3", "4", "6"];
    expect(await changedSince(ctx, first, members)).toEqual(new Set());
    expect(await changedSince(ctx, first, [])).toEqual(new Set());
    // a mass step names only the first ones it was for; one that was undone since doesn't count
    const mass = await w.store.actions.record(row({ targetIds: ["5", "1"] }));
    await w.store.actions.progress(mass, w.guild.id, ["1", "6"]);
    await w.store.actions.finish(mass, w.guild.id, { status: "done", error: null, resultSummary: null, undo: null, createdIds: [], snapshot: null });
    const undone = await act({ targetIds: ["2"] });
    await w.store.actions.claimUndo(w.guild.id, undone.id, "u");
    await act({ targetIds: ["2"], undoesActionId: undone.id });
    await w.store.actions.finishUndo(w.guild.id, undone.id, true, "");
    // nor does an earlier go at undoing this one
    await act({ targetIds: ["3"], undoesActionId: first.id });
    const byHand = { guildId: w.guild.id, caseNumber: 9, moderatorId: w.members.admin.id, targetId: "4", createdAt: new Date(first.createdAt.getTime() + 400) };
    w.db.rows.set(modCases, [byHand]);
    expect(await changedSince(ctx, first, members)).toEqual(new Set(["1", "6", "4"]));
    // the same answer as asking for each of them
    for (const id of members) {
      const refused = await requireNoNewerAction(ctx, first, [id]).then(() => false, () => true);
      expect(refused, id).toBe(["1", "4", "6"].includes(id));
    }
  });

  it("leaves out the cases the action wrote itself, however long it took", async () => {
    const first = await act({ targetIds: ["77", "78"] });
    const later = (caseNumber: number, targetId: string) => ({ guildId: w.guild.id, caseNumber, moderatorId: ctx.member.id, targetId, createdAt: new Date(first.createdAt.getTime() + 20 * 60_000) });
    w.db.rows.set(modCases, [later(4, "77"), later(5, "78"), later(6, "78")]);
    expect(await changedSince(ctx, first, ["77", "78"])).toEqual(new Set(["77", "78"]));
    expect(await changedSince(ctx, first, ["77", "78"], [4, 5])).toEqual(new Set(["78"]));
  });

  it("counts every newer step, whatever the bot's clock says", async () => {
    const first = await act();
    const newer = await act();
    const undone = await act();
    await w.store.actions.claimUndo(w.guild.id, undone.id, "u");
    await act({ undoesActionId: undone.id });
    await w.store.actions.finishUndo(w.guild.id, undone.id, true, "");
    const recent = vi.spyOn(w.store.actions, "recent");
    for (const skew of [0, -90 * 60_000, 5 * 3_600_000]) {
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + skew });
      try {
        expect(await changedSince(ctx, first, ["77"])).toEqual(new Set(["77"]));
        await expect(requireNoNewerAction(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining(`#${newer.id}`) });
      } finally {
        vi.useRealTimers();
      }
    }
    // stored times are the database's: a window worked out from this clock could miss some
    for (const [, filter] of recent.mock.calls) expect(filter.sinceHours).toBeUndefined();
  });

  it("names nobody when it can't check", async () => {
    const first = await act();
    w.db.failing.on = true;
    await expect(changedSince(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift", reason: expect.stringContaining("can't check") });
    w.db.failing.on = false;
    vi.spyOn(w.store.actions, "newerTouching").mockRejectedValue(new Error("down"));
    await expect(changedSince(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift" });
  });
});
