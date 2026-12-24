import { modCases } from "@knox/db";
import { beforeEach, describe, expect, it } from "vitest";
import { driftFields, fieldUndo, requireNoNewerAction, restoreOverwrites, sameJson, snapshotOverwrites, type FieldUndoData } from "./undo-kit.js";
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

  it("refuses when it can't check", async () => {
    const first = await act();
    w.db.failing.on = true;
    await expect(requireNoNewerAction(ctx, first, ["77"])).rejects.toMatchObject({ code: "drift" });
  });
});
