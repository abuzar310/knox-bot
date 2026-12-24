// What every AgentStore must do (design.md §1.6, §1.10): the memory store and the Postgres store both run this suite.
// Tests only: call storeContract() from a *.test.ts file.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { snowflake } from "./ids.js";
import type { AgentStore, NewActionRow, NewPlan, NewTurn, TurnFinish, UndoPlan } from "../types.js";

export type StoreHarness = {
  store: AgentStore;
  /** two guilds that exist (the database store has foreign keys to guilds) */
  guildA: string;
  guildB: string;
  /** time passes: every stored row is `ms` older (move the clock, or shift the stored times back) */
  advance(ms: number): Promise<void> | void;
  cleanup?(): Promise<void> | void;
};

const HOUR = 3_600_000;
const USER = snowflake(501);
const OTHER = snowflake(502);
const CHANNEL = snowflake(601);
const CARD = snowflake(701);
const TARGET = snowflake(801);

const UNDO: UndoPlan = { tool: "edit_channel", data: { target: { id: TARGET }, before: { slowmode: 0 }, after: { slowmode: 10 } }, summary: "set the slowmode back to 0 s", fidelity: "full" };

export function storeContract(name: string, makeHarness: () => Promise<StoreHarness> | StoreHarness): void {
  describe(`${name} keeps the store contract`, () => {
    let h: StoreHarness;
    let s: AgentStore;
    let n = 0;
    const run = Date.now().toString(36);
    const id = (prefix: string) => `${prefix}${run}${(n++).toString(36)}`;

    const turn = (over: Partial<NewTurn> = {}): NewTurn => ({ id: id("t"), guildId: h.guildA, channelId: CHANNEL, userId: USER, mode: "agent", entry: "mention", parentTurnId: null, question: "set the slowmode", ...over });
    const finish = (over: Partial<TurnFinish> = {}): TurnFinish => ({ status: "answered", answer: "done", model: "m", requests: 2, tools: ["edit_channel"], webSearches: 0, costUsd: 0.25, tainted: false, sensitive: false, planId: null, ms: 900, ...over });
    const plan = (over: Partial<NewPlan> = {}): NewPlan => ({
      id: id("p"),
      guildId: h.guildA,
      channelId: CHANNEL,
      requesterId: USER,
      turnId: "t1",
      instruction: "ban them",
      steps: [{ step: 1, tool: "ban_user", rawInput: { user: TARGET }, prepared: { input: { id: TARGET }, summary: `ban <@${TARGET}>`, risk: "confirm", targets: [{ kind: "user", id: TARGET, label: "@x" }] }, why: "risk" }],
      tainted: true,
      taintSources: ["recent chat"],
      askedAt: 1_700_000_000_000,
      attachments: [],
      replyVisibility: "public",
      ttlMinutes: 10,
      ...over,
    });
    const action = (over: Partial<NewActionRow> = {}): NewActionRow => ({
      guildId: h.guildA,
      channelId: CHANNEL,
      turnId: "t1",
      planId: null,
      step: 1,
      tool: "edit_channel",
      requesterId: USER,
      approverId: null,
      input: { channel: TARGET, slowmode: 10 },
      summary: "set the slowmode",
      risk: "low",
      status: "running",
      error: null,
      resultSummary: null,
      undo: null,
      auditReason: "ZARU AI · x",
      targetIds: [TARGET],
      createdIds: [],
      ...over,
    });
    const done = (over: Partial<Parameters<AgentStore["actions"]["finish"]>[2]> = {}) => ({ status: "done" as const, error: null, resultSummary: "ok", undo: null, createdIds: [], snapshot: null, ...over });
    const card = async (over: Partial<NewPlan> = {}) => {
      const made = await s.plans.create(plan(over));
      await s.plans.setCard(made.id, made.guildId, CHANNEL, CARD);
      return made;
    };
    const claim = (planId: string, over: Partial<Parameters<AgentStore["plans"]["claim"]>[0]> = {}) => s.plans.claim({ id: planId, guildId: h.guildA, userId: USER, cardMessageId: CARD, ...over });

    beforeEach(async () => {
      h = await makeHarness();
      s = h.store;
    });
    afterEach(async () => {
      await h.cleanup?.();
    });

    describe("turns", () => {
      it("starts, finishes and reads a turn, only in its own guild", async () => {
        const t = turn();
        await s.turns.start(t);
        expect((await s.turns.get(h.guildA, t.id))?.status ?? null).toBeNull();
        await s.turns.finish(t.id, h.guildB, finish({ answer: "wrong guild" }));
        expect((await s.turns.get(h.guildA, t.id))?.status ?? null).toBeNull();
        await s.turns.finish(t.id, h.guildA, finish({ tainted: true, tools: ["a", "b"] }));
        expect(await s.turns.get(h.guildA, t.id)).toMatchObject({ ...t, status: "answered", answer: "done", tainted: true, tools: ["a", "b"], costUsd: 0.25 });
        expect(await s.turns.get(h.guildB, t.id)).toBeNull();
      });

      it("finds a turn by any message that carries its answer", async () => {
        const t = turn();
        await s.turns.start(t);
        const messages = [snowflake(911), snowflake(912)];
        await s.turns.linkMessages(t.id, h.guildA, CHANNEL, messages);
        for (const m of messages) expect((await s.turns.byMessage(h.guildA, m))?.id).toBe(t.id);
        expect(await s.turns.byMessage(h.guildB, messages[0]!)).toBeNull();
        expect(await s.turns.byMessage(h.guildA, snowflake(913))).toBeNull();
      });

      it("lists one person's finished turns of the last minutes, newest first", async () => {
        const [old, running, other] = [turn(), turn(), turn({ userId: OTHER })];
        await s.turns.start(old);
        await s.turns.finish(old.id, h.guildA, finish());
        await h.advance(3 * HOUR);
        const made = [turn(), turn()];
        for (const t of [...made, running, other]) {
          await s.turns.start(t);
          await h.advance(1_000);
          if (t !== running) await s.turns.finish(t.id, h.guildA, finish());
        }
        const ask = (over: object = {}) => s.turns.recent(h.guildA, { userId: USER, mode: "agent", sinceMinutes: 120, limit: 5, ...over });
        expect((await ask()).map((t) => t.id)).toEqual([made[1]!.id, made[0]!.id]);
        expect((await ask({ limit: 1 })).map((t) => t.id)).toEqual([made[1]!.id]);
        expect(await ask({ mode: "answer" })).toEqual([]);
        expect(await s.turns.recent(h.guildB, { userId: USER, mode: "agent", sinceMinutes: 120, limit: 5 })).toEqual([]);
      });

      it("counts one person's turns and a guild's spend for the UTC day", async () => {
        const [a, b, c, d] = [turn(), turn(), turn({ mode: "answer" }), turn({ guildId: h.guildB })];
        for (const t of [a, b, c, d]) await s.turns.start(t);
        await s.turns.finish(a.id, h.guildA, finish({ webSearches: 3, costUsd: 0.5 }));
        await s.turns.finish(b.id, h.guildA, finish({ costUsd: 0.25 }));
        await s.turns.finish(d.id, h.guildB, finish({ costUsd: 9 }));
        expect(await s.turns.countToday(h.guildA, USER, "agent")).toEqual({ turns: 2, searchTurns: 1 });
        expect(await s.turns.countToday(h.guildA, USER, "answer")).toEqual({ turns: 1, searchTurns: 0 });
        expect(await s.turns.countToday(h.guildA, OTHER, "agent")).toEqual({ turns: 0, searchTurns: 0 });
        const today = await s.turns.guildToday(h.guildA);
        expect(today.costUsd).toBeCloseTo(0.75);
        expect(today.webSearches).toBe(3);
        await h.advance(25 * HOUR);
        expect(await s.turns.countToday(h.guildA, USER, "agent")).toEqual({ turns: 0, searchTurns: 0 });
        expect(await s.turns.guildToday(h.guildA)).toEqual({ costUsd: 0, webSearches: 0 });
      });

      it("starts the caps again at midnight UTC, not 24 hours later", async () => {
        const t = turn();
        await s.turns.start(t);
        await s.turns.finish(t.id, h.guildA, finish({ webSearches: 1 }));
        // far enough to pass a midnight whether the clock moves on or the rows move back; under 24 hours at any time but midnight
        const sinceMidnight = Date.now() % (24 * HOUR);
        await h.advance(Math.max(sinceMidnight, 24 * HOUR - sinceMidnight) + 60_000);
        expect(await s.turns.countToday(h.guildA, USER, "agent")).toEqual({ turns: 0, searchTurns: 0 });
        expect(await s.turns.guildToday(h.guildA)).toEqual({ costUsd: 0, webSearches: 0 });
      });

      it("keeps no words of a turn that used somebody's notes or reminders, nor of what goes on from it", async () => {
        const words = async (id: string) => {
          const row = await s.turns.get(h.guildA, id);
          return [row?.question, row?.answer];
        };
        const [quiet, deep, plain] = [turn(), turn({ question: "[deep] what did I tell you" }), turn()];
        const next = turn({ parentTurnId: quiet.id });
        const last = turn({ parentTurnId: next.id });
        const other = turn({ parentTurnId: plain.id });
        for (const t of [quiet, deep, plain, next, last, other]) {
          await s.turns.start(t);
          await s.turns.finish(t.id, h.guildA, finish({ tools: t === quiet || t === deep ? ["my_memory"] : ["edit_channel"] }));
        }
        for (const t of [quiet, next, last]) expect(await words(t.id)).toEqual(["", ""]);
        // the label counts toward the day's limit for the stronger model
        expect(await words(deep.id)).toEqual(["[deep] ", ""]);
        for (const t of [plain, other]) expect(await words(t.id)).toEqual(["set the slowmode", "done"]);
        // what it cost and used is no secret
        expect(await s.turns.get(h.guildA, quiet.id)).toMatchObject({ status: "answered", tools: ["my_memory"], costUsd: 0.25 });
      });

      it("fails turns a restart interrupted, and only those", async () => {
        const [old, ended, fresh] = [turn(), turn(), turn()];
        const silent = turn({ guildId: h.guildB, mode: "answer" });
        for (const t of [old, ended, silent]) await s.turns.start(t);
        await s.turns.finish(ended.id, h.guildA, finish());
        const messages = [snowflake(921), snowflake(922)];
        await s.turns.linkMessages(old.id, h.guildA, CHANNEL, messages);
        await s.turns.linkMessages(ended.id, h.guildA, CHANNEL, [snowflake(923)]);
        await h.advance(HOUR);
        await s.turns.start(fresh);
        const cut = (await s.turns.get(h.guildA, fresh.id))!.createdAt;
        const before = new Date(cut.getTime() - 60_000);
        const failed = (await s.turns.failInterrupted(before)).sort((a, b) => a.mode.localeCompare(b.mode));
        for (const t of failed) t.messages.sort((a, b) => a.messageId.localeCompare(b.messageId));
        // with what they had posted, so that it can say so
        expect(failed).toEqual([
          { id: old.id, guildId: h.guildA, mode: "agent", messages: messages.map((messageId) => ({ channelId: CHANNEL, messageId })) },
          { id: silent.id, guildId: h.guildB, mode: "answer", messages: [] },
        ]);
        expect(await s.turns.failInterrupted(before)).toEqual([]);
        // nobody knows what it had read by then
        expect(await s.turns.get(h.guildA, old.id)).toMatchObject({ status: "failed", tainted: true, sensitive: true, question: "" });
        expect(await s.turns.get(h.guildA, ended.id)).toMatchObject({ status: "answered", tainted: false, sensitive: false });
        expect((await s.turns.get(h.guildA, fresh.id))?.status ?? null).toBeNull();
      });
    });

    describe("plans", () => {
      it("stores a plan whole and gives it a deadline", async () => {
        const wanted = plan();
        const made = await s.plans.create(wanted);
        const { ttlMinutes, ...rest } = wanted;
        expect(made).toMatchObject({ ...rest, status: "pending", results: [], cardMessageId: null, decidedBy: null });
        expect(made.expiresAt.getTime() - made.createdAt.getTime()).toBeCloseTo(ttlMinutes * 60_000, -3);
        expect(await s.plans.get(h.guildA, made.id)).toEqual(made);
        expect(await s.plans.get(h.guildB, made.id)).toBeNull();
      });

      it("ends at its own time or at notAfter, whichever comes first", async () => {
        const old = await card({ ttlMinutes: 10 });
        await h.advance(6 * 60_000);
        // a card that takes the place of another lives as long as that one had left
        const notAfter = (await s.plans.get(h.guildA, old.id))!.expiresAt;
        const taking = await card({ ttlMinutes: 10, notAfter });
        expect(taking.expiresAt).toEqual(notAfter);
        expect(await s.plans.get(h.guildA, taking.id)).toMatchObject({ expiresAt: notAfter });
        expect(taking).not.toHaveProperty("notAfter");
        const shorter = await card({ ttlMinutes: 1, notAfter });
        expect(shorter.expiresAt.getTime() - shorter.createdAt.getTime()).toBeCloseTo(60_000, -3);

        await h.advance(5 * 60_000);
        expect(await claim(taking.id)).toBeNull();
        expect((await s.plans.expireDue()).map((p) => p.id).sort()).toEqual([old.id, taking.id, shorter.id].sort());
        // made after that time: over from the start
        const late = await card({ ttlMinutes: 10, notAfter: (await s.plans.get(h.guildA, old.id))!.expiresAt });
        expect(await claim(late.id)).toBeNull();
      });

      it("lets only the requester claim, in this guild, on the card's own message", async () => {
        const made = await s.plans.create(plan());
        expect(await claim(made.id)).toBeNull(); // no card yet
        await s.plans.setCard(made.id, h.guildB, CHANNEL, CARD);
        expect(await claim(made.id)).toBeNull();
        await s.plans.setCard(made.id, h.guildA, CHANNEL, CARD);
        expect(await claim(made.id, { userId: OTHER })).toBeNull();
        expect(await claim(made.id, { guildId: h.guildB })).toBeNull();
        expect(await claim(made.id, { cardMessageId: snowflake(702) })).toBeNull();
        expect(await claim(made.id)).toMatchObject({ id: made.id, status: "running", decidedBy: USER });
      });

      it("gives one of two simultaneous claims the plan", async () => {
        const made = await card();
        const both = await Promise.all([claim(made.id), claim(made.id)]);
        expect(both.filter(Boolean)).toHaveLength(1);
        expect(await claim(made.id)).toBeNull();
      });

      it("gives a plan that is approved and cancelled at once to one of the two", async () => {
        const made = await card();
        const [claimed, cancelled] = await Promise.all([claim(made.id), s.plans.cancel(made.id, h.guildA, USER)]);
        expect([claimed !== null, cancelled].filter(Boolean)).toHaveLength(1);
        expect((await s.plans.get(h.guildA, made.id))?.status).toBe(cancelled ? "cancelled" : "running");
      });

      it("refuses a claim after the deadline and expires the plan once", async () => {
        const late = await card();
        const open = await card({ ttlMinutes: 60 });
        await h.advance(11 * 60_000);
        expect(await claim(late.id)).toBeNull();
        expect((await s.plans.expireDue()).map((p) => p.id)).toContain(late.id);
        expect((await s.plans.get(h.guildA, late.id))?.status).toBe("expired");
        expect((await s.plans.get(h.guildA, open.id))?.status).toBe("pending");
        expect((await s.plans.expireDue()).map((p) => p.id)).not.toContain(late.id);
      });

      it("finishes a running plan with its results", async () => {
        const made = await card();
        await claim(made.id);
        const results = [{ step: 1, ok: true, line: "✅ banned", actionId: 4 }];
        await s.plans.finish(made.id, h.guildB, "failed", []);
        expect((await s.plans.get(h.guildA, made.id))?.status).toBe("running");
        await s.plans.finish(made.id, h.guildA, "done", results);
        expect(await s.plans.get(h.guildA, made.id)).toMatchObject({ status: "done", results });
      });

      it("finishes only a running plan", async () => {
        const [waiting, cancelled] = [await card(), await card()];
        await s.plans.cancel(cancelled.id, h.guildA, USER);
        for (const { id } of [waiting, cancelled]) await s.plans.finish(id, h.guildA, "done", [{ step: 1, ok: true, line: "late", actionId: null }]);
        expect(await s.plans.get(h.guildA, waiting.id)).toMatchObject({ status: "pending", results: [] });
        expect(await s.plans.get(h.guildA, cancelled.id)).toMatchObject({ status: "cancelled", results: [] });
      });

      it("cancels only a pending plan, only for the requester", async () => {
        const made = await card();
        expect(await s.plans.cancel(made.id, h.guildA, OTHER)).toBe(false);
        expect(await s.plans.cancel(made.id, h.guildB, USER)).toBe(false);
        expect(await s.plans.cancel(made.id, h.guildA, USER)).toBe(true);
        expect(await s.plans.cancel(made.id, h.guildA, USER)).toBe(false);
        expect(await claim(made.id)).toBeNull();
      });

      it("fails plans a restart interrupted and returns them", async () => {
        const stuck = await card();
        const waiting = await card({ ttlMinutes: 600 });
        await claim(stuck.id);
        await h.advance(HOUR);
        const now = await card();
        await claim(now.id);
        const cut = (await s.plans.get(h.guildA, now.id))!.decidedAt!;
        const failed = await s.plans.failInterrupted(new Date(cut.getTime() - 60_000));
        const mine = failed.filter((p) => [stuck.id, waiting.id, now.id].includes(p.id));
        expect(mine.map((p) => p.id)).toEqual([stuck.id]);
        expect(JSON.stringify(mine[0]!.results)).toContain("interrupted by a restart");
        expect((await s.plans.get(h.guildA, stuck.id))?.status).toBe("failed");
        expect((await s.plans.get(h.guildA, waiting.id))?.status).toBe("pending");
        expect((await s.plans.get(h.guildA, now.id))?.status).toBe("running");
      });
    });

    describe("a person's recent plans", () => {
      it("come newest first, and one past its time counts as expired", async () => {
        const first = await card();
        await h.advance(11 * 60_000);
        const second = await card();
        await card({ requesterId: OTHER });
        const rows = await s.plans.recent(h.guildA, { requesterId: USER, sinceMinutes: 120, limit: 5 });
        expect(rows.map((p) => [p.id, p.status])).toEqual([[second.id, "pending"], [first.id, "expired"]]);
        expect(await s.plans.recent(h.guildA, { requesterId: USER, sinceMinutes: 5, limit: 5 })).toHaveLength(1);
        expect(await s.plans.recent(h.guildB, { requesterId: USER, sinceMinutes: 120, limit: 5 })).toEqual([]);
      });
    });

    describe("actions", () => {
      it("records a running row and finishes it, only in its own guild", async () => {
        const rowId = await s.actions.record(action());
        expect(await s.actions.get(h.guildA, rowId)).toMatchObject({ id: rowId, ...action(), undoState: "none", undoExpiresAt: null, progressIds: [], snapshot: null });
        expect(await s.actions.get(h.guildB, rowId)).toBeNull();
        await s.actions.finish(rowId, h.guildB, done());
        expect((await s.actions.get(h.guildA, rowId))?.status).toBe("running");
        await s.actions.finish(rowId, h.guildA, done({ undo: UNDO, createdIds: [snowflake(9)] }));
        const row = (await s.actions.get(h.guildA, rowId))!;
        expect(row).toMatchObject({ status: "done", resultSummary: "ok", undo: UNDO, undoState: "available", createdIds: [snowflake(9)] });
        expect(row.undoExpiresAt!.getTime()).toBeGreaterThan(row.createdAt.getTime());
      });

      it("keeps failed and refused rows with their error and no Undo", async () => {
        const failed = await s.actions.record(action());
        await s.actions.finish(failed, h.guildA, done({ status: "failed", error: "Discord said no" }));
        expect(await s.actions.get(h.guildA, failed)).toMatchObject({ status: "failed", error: "Discord said no", undoState: "none" });
        const refused = await s.actions.record(action({ status: "refused", error: "you can't" }));
        expect(await s.actions.get(h.guildA, refused)).toMatchObject({ status: "refused", error: "you can't", undoState: "none" });
      });

      it("offers the Undo of a step that failed half-way", async () => {
        const rowId = await s.actions.record(action());
        await s.actions.finish(rowId, h.guildA, done({ status: "failed", error: "stopped after 2 of 5", undo: UNDO }));
        expect(await s.actions.get(h.guildA, rowId)).toMatchObject({ status: "failed", undo: UNDO, undoState: "available" });
        expect((await s.actions.recent(h.guildA, { undoable: true, limit: 5 })).map((r) => r.id)).toEqual([rowId]);
        expect((await s.actions.claimUndo(h.guildA, rowId, USER))?.id).toBe(rowId);
      });

      it("stops offering an Undo once it has expired", async () => {
        const [short, long] = [await s.actions.record(action()), await s.actions.record(action())];
        await s.actions.finish(short, h.guildA, done({ undo: { ...UNDO, ttlHours: 1 } }));
        await s.actions.finish(long, h.guildA, done({ undo: { ...UNDO, ttlHours: 10 } }));
        await h.advance(2 * HOUR);
        expect((await s.actions.recent(h.guildA, { undoable: true, limit: 5 })).map((r) => r.id)).toEqual([long]);
      });

      it("offers the Undo of a step recorded as done, until its deadline", async () => {
        const short = await s.actions.record(action({ status: "done", undo: { ...UNDO, ttlHours: 1 } }));
        const long = await s.actions.record(action({ status: "done", undo: UNDO }));
        const unfinished = await s.actions.record(action({ undo: UNDO }));
        const row = (await s.actions.get(h.guildA, short))!;
        expect(row).toMatchObject({ status: "done", undoState: "available", undo: { ttlHours: 1 } });
        expect(row.undoExpiresAt!.getTime() - row.createdAt.getTime()).toBe(HOUR);
        expect(await s.actions.get(h.guildA, unfinished)).toMatchObject({ undoState: "none", undoExpiresAt: null });
        const undoable = async () => (await s.actions.recent(h.guildA, { undoable: true, limit: 9 })).map((r) => r.id);
        expect(await undoable()).toEqual([long, short]);
        await h.advance(2 * HOUR);
        expect(await undoable()).toEqual([long]);
      });

      it("round-trips a delete's snapshot; other rows read null", async () => {
        const snapshot = { name: "general", topic: null, overwrites: [{ id: TARGET, allow: "1024", deny: "0" }], position: 3, nsfw: false };
        const [a, b] = [await s.actions.record(action()), await s.actions.record(action())];
        await s.actions.finish(a, h.guildA, done({ snapshot }));
        await s.actions.finish(b, h.guildA, done());
        expect((await s.actions.get(h.guildA, a))?.snapshot).toEqual(snapshot);
        expect((await s.actions.get(h.guildA, b))?.snapshot).toBeNull();
      });

      it("saves a mass step's progress", async () => {
        const rowId = await s.actions.record(action());
        await s.actions.progress(rowId, h.guildB, ["1"]);
        expect((await s.actions.get(h.guildA, rowId))?.progressIds).toEqual([]);
        await s.actions.progress(rowId, h.guildA, [USER, OTHER]);
        expect((await s.actions.get(h.guildA, rowId))?.progressIds).toEqual([USER, OTHER]);
        // an earlier save that arrives late never shortens the list
        await s.actions.progress(rowId, h.guildA, [USER]);
        expect((await s.actions.get(h.guildA, rowId))?.progressIds).toEqual([USER, OTHER]);
      });

      it("lists recent rows newest first, by every filter", async () => {
        const old = await s.actions.record(action());
        await h.advance(3 * HOUR);
        const a = await s.actions.record(action({ turnId: "t2", planId: "p2" }));
        const b = await s.actions.record(action({ requesterId: OTHER, channelId: snowflake(602) }));
        const foreign = await s.actions.record(action({ guildId: h.guildB }));
        await s.actions.finish(a, h.guildA, done({ undo: UNDO }));
        const list = async (f: Omit<Parameters<AgentStore["actions"]["recent"]>[1], "limit">, limit = 20) => (await s.actions.recent(h.guildA, { ...f, limit })).map((r) => r.id);
        expect(await list({})).toEqual([b, a, old]);
        expect(await list({}, 1)).toEqual([b]);
        expect(await list({ sinceHours: 1 })).toEqual([b, a]);
        expect(await list({ requesterId: USER })).toEqual([a, old]);
        expect(await list({ channelId: snowflake(602) })).toEqual([b]);
        expect(await list({ planId: "p2" })).toEqual([a]);
        expect(await list({ turnId: "t2" })).toEqual([a]);
        expect(await list({ undoable: true })).toEqual([a]);
        expect(await list({})).not.toContain(foreign);
      });

      it("finds the newest finished row that touched a target since", async () => {
        const first = await s.actions.record(action());
        await s.actions.finish(first, h.guildA, done());
        const touching = () => s.actions.newerTouching(h.guildA, first, [TARGET, snowflake(1)]);
        expect(await touching()).toBeNull();
        await s.actions.record(action({ status: "refused", error: "no" }));
        const failed = await s.actions.record(action());
        await s.actions.finish(failed, h.guildA, done({ status: "failed", error: "x" }));
        const elsewhere = await s.actions.record(action({ guildId: h.guildB }));
        await s.actions.finish(elsewhere, h.guildB, done());
        const other = await s.actions.record(action({ targetIds: [snowflake(77)] }));
        await s.actions.finish(other, h.guildA, done());
        expect(await touching()).toBeNull();
        const second = await s.actions.record(action());
        await s.actions.finish(second, h.guildA, done());
        expect((await touching())?.id).toBe(second);
        const undone = await s.actions.record(action({ undoesActionId: second }));
        await s.actions.finish(undone, h.guildA, done());
        expect((await touching())?.id).toBe(undone);
        expect(await s.actions.newerTouching(h.guildA, 0, [])).toBeNull();
        // what undoes the first one itself is no later change
        const back = await s.actions.record(action({ undoesActionId: first }));
        await s.actions.finish(back, h.guildA, done());
        expect((await touching())?.id).toBe(undone);
      });

      it("counts a mass step that failed half-way, by everything it had done", async () => {
        const first = await s.actions.record(action());
        const touching = async (target: string) => (await s.actions.newerTouching(h.guildA, first, [target]))?.id ?? null;
        const half = await s.actions.record(action({ targetIds: [snowflake(77)] }));
        await s.actions.progress(half, h.guildA, [TARGET]);
        expect(await touching(TARGET)).toBeNull(); // still running: its lock is what keeps others away
        await s.actions.finish(half, h.guildA, done({ status: "failed", error: "x" }));
        expect(await touching(TARGET)).toBe(half);
        expect(await touching(snowflake(77))).toBe(half);
        const kept = await s.actions.record(action({ targetIds: [snowflake(78)] }));
        await s.actions.finish(kept, h.guildA, done({ status: "failed", error: "x", undo: UNDO }));
        expect(await touching(snowflake(78))).toBe(kept);
      });

      it("ends the row of an undo that worked as \"undo\", and one that didn't as \"failed\"", async () => {
        const first = await s.actions.record(action());
        const [ok, bad] = [await s.actions.record(action({ undoesActionId: first })), await s.actions.record(action({ undoesActionId: first }))];
        await s.actions.finish(ok, h.guildA, done());
        await s.actions.finish(bad, h.guildA, done({ status: "failed", error: "x" }));
        expect(await s.actions.get(h.guildA, ok)).toMatchObject({ status: "undo", undoesActionId: first });
        expect((await s.actions.get(h.guildA, bad))?.status).toBe("failed");
      });

      it("knows who a created thing was made for", async () => {
        const rowId = await s.actions.record(action());
        expect(await s.actions.creatorOf(h.guildA, snowflake(55))).toBeNull();
        await s.actions.finish(rowId, h.guildA, done({ createdIds: [snowflake(55), snowflake(56)] }));
        expect((await s.actions.creatorOf(h.guildA, snowflake(56)))?.id).toBe(rowId);
        expect(await s.actions.creatorOf(h.guildB, snowflake(56))).toBeNull();
        // a step that didn't work made nothing for anyone
        const failed = await s.actions.record(action({ createdIds: [snowflake(57)] }));
        expect(await s.actions.creatorOf(h.guildA, snowflake(57))).toBeNull();
        await s.actions.finish(failed, h.guildA, done({ status: "failed", error: "x", createdIds: [snowflake(57)] }));
        expect(await s.actions.creatorOf(h.guildA, snowflake(57))).toBeNull();
      });

      it("lets one person claim an Undo, once, in this guild, before it expires", async () => {
        const make = async (undo = UNDO) => {
          const rowId = await s.actions.record(action());
          await s.actions.finish(rowId, h.guildA, done({ undo }));
          return rowId;
        };
        const a = await make();
        expect(await s.actions.claimUndo(h.guildB, a, USER)).toBeNull();
        const both = await Promise.all([s.actions.claimUndo(h.guildA, a, USER), s.actions.claimUndo(h.guildA, a, OTHER)]);
        expect(both.filter(Boolean)).toHaveLength(1);
        await s.actions.finishUndo(h.guildA, a, true, "put back");
        expect(await s.actions.get(h.guildA, a)).toMatchObject({ undoState: "done", undoNote: "put back" });
        expect(await s.actions.claimUndo(h.guildA, a, USER)).toBeNull();

        const b = await make();
        await s.actions.claimUndo(h.guildA, b, USER);
        await s.actions.finishUndo(h.guildA, b, false, "changed since");
        // one that didn't work can be tried again, by anyone who may
        expect(await s.actions.get(h.guildA, b)).toMatchObject({ undoState: "available", undoneBy: null, undoneAt: null, undoNote: "changed since" });
        expect((await s.actions.claimUndo(h.guildA, b, OTHER))?.undoneBy).toBe(OTHER);

        const [short, late] = [await make({ ...UNDO, ttlHours: 1 }), await make({ ...UNDO, ttlHours: 1 })];
        await s.actions.claimUndo(h.guildA, late, USER);
        await h.advance(2 * HOUR);
        expect(await s.actions.claimUndo(h.guildA, short, USER)).toBeNull();
        await s.actions.finishUndo(h.guildA, late, false, "Discord said no");
        expect(await s.actions.get(h.guildA, late)).toMatchObject({ undoState: "expired", undoNote: "Discord said no" });
        expect(await s.actions.claimUndo(h.guildA, await s.actions.record(action()), USER)).toBeNull();
      });

      it("finishes only an Undo somebody claimed", async () => {
        const rowId = await s.actions.record(action());
        await s.actions.finish(rowId, h.guildA, done({ undo: UNDO }));
        await s.actions.finishUndo(h.guildA, rowId, true, "nobody claimed it");
        expect(await s.actions.get(h.guildA, rowId)).toMatchObject({ undoState: "available", undoneAt: null, undoNote: null });
        await s.actions.claimUndo(h.guildA, rowId, USER);
        await s.actions.finishUndo(h.guildA, rowId, false, "changed since");
        await s.actions.finishUndo(h.guildA, rowId, true, "late");
        expect(await s.actions.get(h.guildA, rowId)).toMatchObject({ undoState: "available", undoNote: "changed since" });
      });

      it("leaves a step alone once it has ended, whatever finishes late", async () => {
        const stuck = await s.actions.record(action());
        await h.advance(HOUR);
        const fresh = await s.actions.record(action());
        const cut = (await s.actions.get(h.guildA, fresh))!.createdAt;
        await s.actions.failInterrupted(new Date(cut.getTime() - 60_000));
        const failed = await s.actions.get(h.guildA, stuck);
        expect(failed).toMatchObject({ status: "failed", undoState: "none" });
        await s.actions.finish(stuck, h.guildA, done({ undo: UNDO, createdIds: [snowflake(9)], snapshot: { name: "general" } }));
        expect(await s.actions.get(h.guildA, stuck)).toEqual(failed);
      });

      it("cleans up after a restart", async () => {
        const stuck = await s.actions.record(action());
        const [soon, later] = [await s.actions.record(action()), await s.actions.record(action())];
        await s.actions.finish(soon, h.guildA, done({ undo: { ...UNDO, ttlHours: 1 } }));
        await s.actions.finish(later, h.guildA, done({ undo: { ...UNDO, ttlHours: 10 } }));
        await s.actions.claimUndo(h.guildA, soon, USER);
        await s.actions.claimUndo(h.guildA, later, USER);
        await h.advance(2 * HOUR);
        const fresh = await s.actions.record(action());
        const cut = (await s.actions.get(h.guildA, fresh))!.createdAt;
        expect(await s.actions.failInterrupted(new Date(cut.getTime() - 60_000))).toEqual({ actions: 1, undos: 2 });
        expect((await s.actions.get(h.guildA, stuck))?.status).toBe("failed");
        expect((await s.actions.get(h.guildA, fresh))?.status).toBe("running");
        expect((await s.actions.get(h.guildA, soon))?.undoState).toBe("expired");
        expect(await s.actions.get(h.guildA, later)).toMatchObject({ undoState: "available", undoneBy: null, undoneAt: null });
      });

      it("counts an undo as done when its reverse had finished before the restart", async () => {
        const first = await s.actions.record(action());
        await s.actions.finish(first, h.guildA, done({ undo: UNDO }));
        const at = (await s.actions.claimUndo(h.guildA, first, USER))!.undoneAt!;
        const back = await s.actions.record(action({ undoesActionId: first }));
        await s.actions.finish(back, h.guildA, done());
        expect(await s.actions.failInterrupted(new Date(at.getTime() + 60_000))).toEqual({ actions: 0, undos: 1 });
        expect(await s.actions.get(h.guildA, first)).toMatchObject({ undoState: "done", undoneBy: USER });
      });

      it("leaves an undo alone that was claimed after the restart", async () => {
        const rowId = await s.actions.record(action());
        await s.actions.finish(rowId, h.guildA, done({ undo: { ...UNDO, ttlHours: 10 } }));
        await h.advance(2 * HOUR);
        const at = (await s.actions.claimUndo(h.guildA, rowId, USER))!.undoneAt!;
        expect(at).toBeInstanceOf(Date);
        expect(await s.actions.failInterrupted(new Date(at.getTime() - 60_000))).toEqual({ actions: 0, undos: 0 });
        expect(await s.actions.get(h.guildA, rowId)).toMatchObject({ undoState: "running", undoneBy: USER });
      });
    });

    describe("memories", () => {
      const memory = (over: object = {}) => ({ guildId: h.guildA, scope: "self" as const, subjectId: USER as string | null, text: "likes tea", authorId: USER, audience: "public" as const, originTainted: false, sourceMessageId: null, ...over });

      it("keeps each person's, each server's and each audience's facts apart", async () => {
        const first = await s.memories.add(memory());
        const second = await s.memories.add(memory({ text: "is a dev", originTainted: true }));
        await s.memories.add(memory({ subjectId: OTHER, authorId: OTHER }));
        await s.memories.add(memory({ guildId: h.guildB }));
        const open = await s.memories.add(memory({ scope: "server", subjectId: null, text: "opens at 9" }));
        const staff = await s.memories.add(memory({ scope: "server", subjectId: null, text: "staff only", audience: "staff" }));
        expect((await s.memories.list(h.guildA, "self", USER, { limit: 10 })).map((m) => m.id)).toEqual([second.id, first.id]);
        expect(await s.memories.list(h.guildA, "self", USER, { limit: 1 })).toMatchObject([{ text: "is a dev", originTainted: true }]);
        expect((await s.memories.list(h.guildA, "server", null, { limit: 10, audience: "public" })).map((m) => m.id)).toEqual([open.id]);
        expect((await s.memories.list(h.guildA, "server", null, { limit: 10 })).map((m) => m.id)).toEqual([staff.id, open.id]);
        expect(await s.memories.count(h.guildA, "self", USER)).toBe(2);
        expect(await s.memories.count(h.guildB, "self", USER)).toBe(1);
      });

      it("removes and touches only a row of this guild, scope and subject", async () => {
        const row = await s.memories.add(memory());
        expect(await s.memories.remove(h.guildB, "self", USER, row.id)).toBeNull();
        expect(await s.memories.remove(h.guildA, "self", OTHER, row.id)).toBeNull();
        expect(await s.memories.remove(h.guildA, "server", null, row.id)).toBeNull();
        await s.memories.touch(h.guildB, [row.id]);
        expect((await s.memories.list(h.guildA, "self", USER, { limit: 1 }))[0]?.lastUsedAt).toBeNull();
        await s.memories.touch(h.guildA, [row.id]);
        expect((await s.memories.list(h.guildA, "self", USER, { limit: 1 }))[0]?.lastUsedAt).toBeInstanceOf(Date);
        expect((await s.memories.remove(h.guildA, "self", USER, row.id))?.id).toBe(row.id);
        expect(await s.memories.count(h.guildA, "self", USER)).toBe(0);
      });
    });

    it("finds nothing for an id no row can have", async () => {
      const mine = { guildId: h.guildA, scope: "self" as const, subjectId: USER, text: "likes tea", authorId: USER, audience: "public" as const, originTainted: false, sourceMessageId: null };
      const made = await s.memories.add(mine);
      const rowId = await s.actions.record(action({ status: "done" }));
      const before = await s.actions.get(h.guildA, rowId);
      for (const impossible of [99_999_999_999, 2_147_483_648, 1.5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(await s.actions.get(h.guildA, impossible)).toBeNull();
        expect(await s.actions.claimUndo(h.guildA, impossible, USER)).toBeNull();
        expect(await s.memories.remove(h.guildA, "self", USER, impossible)).toBeNull();
        expect(await s.holds.lift(h.guildA, impossible, USER)).toBe(false);
        await s.actions.finish(impossible, h.guildA, done());
        await s.actions.progress(impossible, h.guildA, [TARGET]);
        await s.actions.finishUndo(h.guildA, impossible, true, "x");
        await s.memories.touch(h.guildA, [impossible]);
      }
      expect(await s.actions.get(h.guildA, rowId)).toEqual(before);
      expect(await s.memories.list(h.guildA, "self", USER, { limit: 9 })).toMatchObject([{ id: made.id, lastUsedAt: null }]);
      await s.memories.touch(h.guildA, [Number.NaN, made.id]);
      expect((await s.memories.list(h.guildA, "self", USER, { limit: 9 }))[0]?.lastUsedAt).toBeInstanceOf(Date);
    });

    describe("velocity and holds", () => {
      it("sums charges by kind, person, guild and time", async () => {
        const record = (guildId: string, requesterId: string, charges: Parameters<AgentStore["velocity"]["record"]>[0]["charges"]) => s.velocity.record({ guildId, requesterId, charges, actionId: null });
        await record(h.guildA, USER, [{ kind: "ban", established: 5, fresh: 0 }]);
        await h.advance(2 * HOUR);
        await record(h.guildA, USER, [{ kind: "ban", established: 1, fresh: 2 }, { kind: "channel", established: 1, fresh: 0 }]);
        await record(h.guildA, USER, [{ kind: "ban", established: 2, fresh: 0 }]);
        await record(h.guildA, OTHER, [{ kind: "ban", established: 9, fresh: 9 }]);
        await record(h.guildB, USER, [{ kind: "ban", established: 9, fresh: 9 }]);
        expect(await s.velocity.sum(h.guildA, USER, new Date(Date.now() - HOUR))).toEqual({ ban: { established: 3, fresh: 2 }, channel: { established: 1, fresh: 0 } });
        expect((await s.velocity.sum(h.guildA, USER, new Date(Date.now() - 5 * HOUR))).ban).toEqual({ established: 8, fresh: 2 });
      });

      it("lets a charge go once the window has passed", async () => {
        await s.velocity.record({ guildId: h.guildA, requesterId: USER, charges: [{ kind: "ban", established: 1, fresh: 0 }], actionId: null });
        const lastMinute = () => s.velocity.sum(h.guildA, USER, new Date(Date.now() - 60_000));
        expect(await lastMinute()).toEqual({ ban: { established: 1, fresh: 0 } });
        await h.advance(61_000);
        expect(await lastMinute()).toEqual({});
      });

      it("holds a person until the hold is lifted in its own guild", async () => {
        expect(await s.holds.active(h.guildA, USER)).toBeNull();
        const hold = await s.holds.add({ guildId: h.guildA, userId: USER, reason: "5 bans in a minute" });
        expect(await s.holds.active(h.guildA, USER)).toMatchObject({ id: hold.id, reason: "5 bans in a minute", liftedAt: null });
        expect(await s.holds.active(h.guildB, USER)).toBeNull();
        expect(await s.holds.active(h.guildA, OTHER)).toBeNull();
        expect(await s.holds.lift(h.guildB, hold.id, OTHER)).toBe(false);
        expect(await s.holds.lift(h.guildA, hold.id, OTHER)).toBe(true);
        expect(await s.holds.lift(h.guildA, hold.id, OTHER)).toBe(false);
        expect(await s.holds.active(h.guildA, USER)).toBeNull();
        const again = await s.holds.add({ guildId: h.guildA, userId: USER, reason: "4 channels in a minute" });
        expect(await s.holds.active(h.guildA, USER)).toMatchObject({ id: again.id, reason: "4 channels in a minute", liftedAt: null });
      });
    });
  });
}
