// The letter box on a real Postgres: what the website puts in, what the bot takes, and what the limits hold.
import { randomUUID } from "node:crypto";
import { PRIVATE_TEXT_TOOLS, PERSONAL_TOOLS } from "@knox/config";
import {
  AI_WEB_CHANNEL, addWebRequest, aiActions, aiHolds, aiPlans, aiTurnMessages, aiTurns, aiWebRequests, applyMigrations, claimWebRequest, clearWebAnswers, createDb, failInterruptedWebRequests, finishWebRequest, forgetWebAnswer, guilds, ledgerPage,
  openHolds, plansOf, readWebRequest, turnFacts, turnWords, waitingCards, webIsBusy, withdrawWebRequest, type KnoxDb, type KnoxPool, type LedgerFilter,
} from "@knox/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KnoxClient } from "../../../client.js";
import { logger } from "../../../logger.js";
import { web } from "../areas/web.js";
import { createWorld, type World } from "../testing/fakes.js";
import { snowflake } from "../testing/ids.js";
import { answerWebRequest, createWebWorker, type WebWorker } from "./worker.js";

const SERVER = process.env.TEST_DATABASE_URL;
const LOOK = { actionIds: [], turnIds: [], planIds: [], ids: [] };
const person = (n: number) => snowflake(5_000 + n);

describe.skipIf(!SERVER)("the dashboard's letter box on Postgres", () => {
  const name = `zaru_web_${process.pid}_${Date.now().toString(36)}`;
  let db: KnoxDb;
  let pool: KnoxPool;
  let w: World;
  let guildId: string;
  const workers: WebWorker[] = [];
  let errors: ReturnType<typeof vi.spyOn>;

  const serverSql = async (statement: string) => {
    const { pool: admin } = createDb(SERVER!);
    await admin.unsafe(statement).finally(() => admin.end());
  };
  beforeAll(async () => {
    await serverSql(`create database ${name}`);
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    await applyMigrations(url.href);
    ({ db, pool } = createDb(url.href));
  }, 60_000);
  afterAll(async () => {
    await pool.end({ timeout: 1 });
    await serverSql(`drop database ${name} with (force)`);
  }, 60_000);
  beforeEach(async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test");
    vi.stubEnv("AI_AGENT", "on");
    errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    w = createWorld();
    Object.assign(w.client, { db, pool });
    guildId = w.guild.id;
    await db.insert(guilds).values({ id: guildId, name: "Home", ownerId: w.guild.ownerId });
  });
  afterEach(async () => {
    for (const worker of workers.splice(0)) {
      worker.stop();
      await worker.drain();
    }
    await db.delete(guilds);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const ask = (userId = person(1), payload: Record<string, unknown> = LOOK) => addWebRequest(db, { guildId, userId, kind: "look", payload });
  const asked = async (userId = person(1), payload?: Record<string, unknown>) => {
    const added = await ask(userId, payload);
    if (!added.ok) throw new Error(added.why);
    return { id: added.id, guildId, userId };
  };
  const status = async (id: string) => (await db.select().from(aiWebRequests).where(eq(aiWebRequests.id, id)))[0]!;
  const until = (id: string, wanted: string) => vi.waitFor(async () => expect((await status(id)).status).toBe(wanted), { timeout: 5_000, interval: 20 });
  const age = (seconds: number) => db.execute(sql`update ai_web_requests set created_at = created_at - ${seconds}::float8 * interval '1 second', expires_at = expires_at - ${seconds}::float8 * interval '1 second'`);
  const done = async () => ({ status: "done" as const, result: { hello: true } });
  const work = (opts: Parameters<typeof createWebWorker>[1] = {}, client: Partial<KnoxClient> = {}): WebWorker => {
    const worker = createWebWorker({ ...w.client, db, pool, ...client } as unknown as KnoxClient, { answer: done, ...opts });
    workers.push(worker);
    return worker;
  };

  describe("asking", () => {
    it("holds the limit when one person asks twenty times at once, and nobody else pays for it", async () => {
      const all = await Promise.all(Array.from({ length: 20 }, () => ask()));
      expect(all.filter((one) => one.ok)).toHaveLength(3);
      expect(all.filter((one) => !one.ok && one.why === "limit")).toHaveLength(17);
      expect(await db.$count(aiWebRequests)).toBe(3);
      expect((await ask(person(2))).ok).toBe(true);
    });

    it("counts thirty a minute, also those that were answered and read", async () => {
      for (let i = 0; i < 30; i++) {
        const ref = await asked();
        await claimWebRequest(db);
        await finishWebRequest(db, ref.id, "done", {});
        await forgetWebAnswer(db, ref);
      }
      expect(await ask()).toEqual({ ok: false, why: "limit" });
      await age(61);
      expect((await ask()).ok).toBe(true);
    });

    it("an expired request and one a crash left running lock nobody out", async () => {
      for (let i = 0; i < 3; i++) await asked();
      await claimWebRequest(db);
      expect((await ask()).ok).toBe(false);
      await age(301);
      expect((await ask()).ok).toBe(true);
    });

    it("refuses what is too big, a server ZARU doesn't know and an id that isn't Discord's, before it writes", async () => {
      expect(await ask(person(1), { text: "x".repeat(9_000) })).toEqual({ ok: false, why: "size" });
      expect(await addWebRequest(db, { guildId: "999999999999999999", userId: person(1), kind: "look", payload: LOOK })).toEqual({ ok: false, why: "no_guild" });
      await expect(ask("somebody")).rejects.toThrow("Discord user id");
      expect(await db.$count(aiWebRequests)).toBe(0);
    });

    it("another person's or another server's request reads as not there", async () => {
      const ref = await asked();
      expect(await readWebRequest(db, ref)).toMatchObject({ status: "pending" });
      for (const other of [{ ...ref, userId: person(2) }, { ...ref, guildId: "999999999999999999" }]) {
        expect(await readWebRequest(db, other)).toBeNull();
        expect(await withdrawWebRequest(db, other)).toBe(false);
      }
    });
  });

  describe("claims", () => {
    it("two bots at once: one gets it", async () => {
      await asked();
      const claims = await Promise.all(Array.from({ length: 8 }, () => claimWebRequest(db)));
      expect(claims.filter(Boolean)).toHaveLength(1);
    });

    it("one claim takes one request, the oldest, however many wait", async () => {
      const refs = [await asked(person(1)), await asked(person(2)), await asked(person(3))];
      expect(await claimWebRequest(db)).toMatchObject({ id: refs[0]!.id });
      expect(await claimWebRequest(db, [person(2)])).toMatchObject({ id: refs[2]!.id });
      expect(await db.$count(aiWebRequests, eq(aiWebRequests.status, "running"))).toBe(2);
    });

    it("knows whether the bot is answering somebody just now", async () => {
      await asked();
      expect(await webIsBusy(db)).toBe(false);
      await claimWebRequest(db);
      expect(await webIsBusy(db)).toBe(true);
      await age(21);
      expect(await webIsBusy(db)).toBe(false);
    });

    it("a request that expired is never taken", async () => {
      await asked();
      await age(11);
      expect(await claimWebRequest(db)).toBeNull();
    });

    it("taken by the bot or taken back by the website, never both", async () => {
      for (let i = 0; i < 25; i++) {
        const ref = await asked(person(i));
        const [claimed, withdrawn] = await Promise.all([claimWebRequest(db), withdrawWebRequest(db, ref)]);
        expect(Number(claimed !== null) + Number(withdrawn)).toBe(1);
      }
    });

    it("a restart closes what was running, and nothing else", async () => {
      const [first, second] = [await asked(person(1)), await asked(person(2))];
      await claimWebRequest(db);
      expect(await failInterruptedWebRequests(db, "restarted")).toBe(1);
      expect(await status(first.id)).toMatchObject({ status: "failed", result: { line: "restarted" } });
      expect(await status(second.id)).toMatchObject({ status: "pending" });
      expect(await claimWebRequest(db)).toMatchObject({ id: second.id });
    });

    it("stores no answer that is too big, and an answer only once", async () => {
      const ref = await asked();
      await claimWebRequest(db);
      expect(await finishWebRequest(db, ref.id, "done", "x".repeat(210_000))).toBe(false);
      expect(await finishWebRequest(db, ref.id, "done", "first")).toBe(true);
      await finishWebRequest(db, ref.id, "done", "second");
      expect(await readWebRequest(db, ref)).toEqual({ status: "done", result: "first" });
    });

    it("an answer is gone once it was read, and after five minutes when nobody came", async () => {
      const [read, left] = [await asked(person(1)), await asked(person(2))];
      for (const ref of [read, left]) {
        await claimWebRequest(db);
        await finishWebRequest(db, ref.id, "done", { names: "somebody" });
      }
      await forgetWebAnswer(db, read);
      expect(await status(read.id)).toMatchObject({ status: "done", result: null, payload: {} });
      expect(await clearWebAnswers(db)).toBe(0);
      await age(301);
      expect(await clearWebAnswers(db)).toBe(1);
      expect(await status(left.id)).toMatchObject({ result: null, payload: {} });
    });
  });

  describe("the worker", () => {
    it("hears a request at once, and takes one that was waiting when it started", async () => {
      const early = await asked(person(1));
      await work({ times: { lookMs: 60_000 } }).start();
      await until(early.id, "done");
      const later = await asked(person(2));
      await until(later.id, "done");
      expect(errors).not.toHaveBeenCalled();
    });

    it("without NOTIFY it looks every two seconds, says so once, and stops looking when it hears again", async () => {
      let hears = false;
      const quiet = { listen: (channel: string, fn: (word: string) => void, up: () => void) => pool.listen(channel, (word) => void (hears && fn(word)), up) };
      const worker = work({ times: { hearMs: 60, lookMs: 50 } }, { pool: quiet as never });
      await worker.start();
      await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1));
      expect(errors.mock.calls[0]!.at(-1)).toMatch(/LISTEN doesn't work/);
      const ref = await asked();
      await until(ref.id, "done");
      await worker.tick();
      hears = true;
      const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
      await worker.tick();
      await vi.waitFor(() => expect(info).toHaveBeenCalledWith("the bot hears the dashboard again"));
      expect(errors).toHaveBeenCalledTimes(1);
      await until((await asked(person(2))).id, "done");
    });

    it("starts looking when LISTEN fails, and tries it again on the tick", async () => {
      const listen = vi.fn().mockRejectedValueOnce(new Error("no connection")).mockImplementation(pool.listen);
      const worker = work({ times: { lookMs: 50 } }, { pool: { listen } as never });
      await worker.start();
      await until((await asked()).id, "done");
      await worker.tick();
      expect(listen).toHaveBeenCalledTimes(2);
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it("the tick finds a request that waited too long to have been heard", async () => {
      const worker = work({ times: { lookMs: 50 } }, { pool: { listen: async () => ({}) } as never });
      await worker.start();
      const ref = await asked();
      await age(4);
      await worker.tick();
      await until(ref.id, "done");
      // from then on it looks by itself
      await until((await asked(person(2))).id, "done");
    });

    it("answers five people at a time and one question of each", async () => {
      let open = 0;
      let most = 0;
      const perPerson = new Map<string, number>();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const answer = vi.fn(async (_: KnoxClient, row: { userId: string }) => {
        most = Math.max(most, ++open);
        perPerson.set(row.userId, (perPerson.get(row.userId) ?? 0) + 1);
        expect(perPerson.get(row.userId)).toBe(1);
        await gate;
        open--;
        perPerson.set(row.userId, 0);
        return done();
      });
      const refs = [await asked(person(0)), await asked(person(0))];
      for (let i = 1; i < 8; i++) refs.push(await asked(person(i)));
      await work({ answer: answer as never }).start();
      await vi.waitFor(() => expect(open).toBe(5));
      expect(answer.mock.calls.map(([, row]) => row.userId)).toEqual([0, 1, 2, 3, 4].map(person));
      release();
      for (const ref of refs) await until(ref.id, "done");
      expect(most).toBe(5);
    });

    it("a crash in between: the next start closes it and never runs it again", async () => {
      const ref = await asked();
      await claimWebRequest(db);
      const answer = vi.fn(done);
      await work({ answer }).start();
      expect(await status(ref.id)).toMatchObject({ status: "failed", result: { line: expect.stringContaining("restarted") } });
      expect(answer).not.toHaveBeenCalled();
    });

    it("in a shutdown it takes nothing new and finishes what it has", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const worker = work({ answer: async () => (await gate, done()) });
      const first = await asked(person(1));
      await worker.start();
      await until(first.id, "running");
      worker.stop();
      const second = await asked(person(2));
      await worker.tick();
      release();
      await worker.drain();
      expect((await status(first.id)).status).toBe("done");
      expect((await status(second.id)).status).toBe("pending");
    });

    it("a request that breaks or hangs gets a line without details", async () => {
      const boom = await asked(person(1));
      const answer = async (_: KnoxClient, row: { userId: string }) => {
        if (row.userId === person(1)) throw new Error("secret detail");
        return new Promise<never>(() => undefined);
      };
      const hangs = await asked(person(2));
      await work({ answer: answer as never, times: { answerMs: 100 } }).start();
      for (const ref of [boom, hangs]) {
        await until(ref.id, "failed");
        expect((await status(ref.id)).result).toEqual({ line: "Couldn't do that right now. Try again in a minute." });
      }
    });

    it("an answer that is too big becomes a failure", async () => {
      const ref = await asked();
      await work({ answer: async () => ({ status: "done", result: "x".repeat(210_000) }) }).start();
      await until(ref.id, "failed");
    });
  });

  describe("the answers", () => {
    const answered = async (userId: string, payload: Record<string, unknown> = LOOK, kind = "look") => {
      const [row] = await db.insert(aiWebRequests).values({ id: `web${randomUUID().slice(0, 8)}`, guildId, userId, kind, payload, expiresAt: new Date(Date.now() + 10_000) }).returning();
      return answerWebRequest(w.client, row!);
    };

    it("checks the person on the live server, whatever the website thought", async () => {
      expect(await answered(w.members.admin.id)).toMatchObject({ status: "done", result: { rank: "admin" } });
      w.home.override("zaru", "deny", { userId: w.members.admin.id });
      for (const who of [w.members.admin, w.members.mod, w.members.member]) expect(await answered(who.id)).toEqual({ status: "refused", result: { line: expect.any(String) } });
      expect(await answered("nobody")).toMatchObject({ status: "refused" });
    });

    it("refuses a kind or a shape it doesn't know, and a user id in the payload", async () => {
      for (const [payload, kind] of [[{}, "look"], [{ ...LOOK, userId: w.members.owner.id }, "look"], [{ ...LOOK, actionIds: ["1"] }, "look"], [LOOK, "undo"], [{ ...LOOK, kind: "look" }, "undo"], [[1], "look"]] as const) {
        expect(await answered(w.members.owner.id, payload as never, kind)).toMatchObject({ status: "refused", result: { code: "version" } });
      }
    });

    it("goes the whole way: asked, heard, looked up and read", async () => {
      const { admin, mod } = w.members;
      const [row] = await db.insert(aiActions).values(action({ requesterId: mod.id, summary: `rename <#${w.channels.general.id}> to "loud place"` })).returning();
      const worker = createWebWorker(w.client);
      workers.push(worker);
      await worker.start();
      const ref = await asked(admin.id, { ...LOOK, actionIds: [row!.id, 999] });
      await until(ref.id, "done");
      expect((await readWebRequest(db, ref))!.result).toMatchObject({ serverOwner: false, rows: { [row!.id]: { text: `rename <#${w.channels.general.id}> to "..."`, in: w.channels.general.id } }, names: { [mod.id]: { kind: "person" } } });
    });

    it("is what the area starts, stops and finishes, and it changes nothing but its own table", async () => {
      const counts = async () => Object.fromEntries((await db.execute<{ t: string; n: number }>(sql`select relname as t, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I', relname), false, true, '')))[1]::text::int as n from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace`)).map(({ t, n }) => [t, n]));
      const before = await counts();
      const written = w.rest.calls?.length ?? 0;
      await web.start!(w.client);
      const ref = await asked(w.members.admin.id);
      await until(ref.id, "done");
      await web.jobs![0]!.run(w.client);
      await web.stop!();
      await web.flush!();
      const late = await asked(w.members.admin.id);
      await web.jobs![0]!.run(w.client);
      expect((await status(late.id)).status).toBe("pending");
      expect(await counts()).toEqual({ ...before, ai_web_requests: 2 });
      expect((w.rest.calls ?? []).slice(written).filter((call) => call.method !== "GET")).toEqual([]);
    });

    it("counts and deletes one person's requests for /privacy", async () => {
      await asked(person(1));
      await asked(person(2));
      expect(await web.personal!.lines(db, guildId, person(1))).toEqual(["AI page on the dashboard: opened once in the last day"]);
      // what the limits of the last minutes count stays, without what is in it
      await db.update(aiWebRequests).set({ status: "done", finishedAt: new Date(), payload: { secret: 1 }, result: { secret: 1 } });
      expect(await web.personal!.forget(db, guildId, person(1))).toEqual({ ai_web_requests: 1 });
      const left = await db.select().from(aiWebRequests);
      expect(left.map((row) => [row.userId, JSON.stringify([row.payload, row.result]).includes("secret")]).sort()).toEqual([[person(1), false], [person(2), true]].sort());
      await db.update(aiWebRequests).set({ createdAt: new Date(Date.now() - 6 * 60_000) });
      expect(await web.personal!.forget(db, guildId, person(1))).toEqual({ ai_web_requests: 1 });
      expect(await web.personal!.lines(db, guildId, person(1))).toEqual([]);
      expect(await db.$count(aiWebRequests)).toBe(1);
    });
  });

  function action(over: Partial<typeof aiActions.$inferInsert> = {}): typeof aiActions.$inferInsert {
    return { guildId, channelId: w.channels.general.id, step: 1, tool: "warn_member", requesterId: person(1), summary: "warn", risk: "low", status: "done", auditReason: "x", ...over };
  }

  describe("what the page reads", () => {
    const [me, other] = [person(1), person(2)];
    const page = async (over: Partial<Parameters<typeof ledgerPage>[2]> = {}, filter: Partial<LedgerFilter> = {}) => {
      const { rows, older } = await ledgerPage(db, guildId, { viewerId: me, ownOnly: false, personalTools: PERSONAL_TOOLS, limit: 50, ...over, filter: { days: 7, ...filter } });
      return { ids: rows.map((row) => row.summary), older: older?.summary ?? null, rows };
    };
    const put = (...rows: Array<Partial<typeof aiActions.$inferInsert>>) => db.insert(aiActions).values(rows.map(action)).returning();

    it("lists newest first, page by page, without the reverses and without other people's own things", async () => {
      const [a] = await put({ summary: "a" }, { summary: "b", requesterId: other }, { summary: "mine", tool: "my_memory" }, { summary: "theirs", tool: "my_memory", requesterId: other });
      await put({ summary: "the undo", status: "undo", undoesActionId: a!.id }, { summary: "a failed undo", status: "failed", undoesActionId: a!.id });
      expect(await page()).toMatchObject({ ids: ["mine", "b", "a"], older: null });
      expect(await page({ ownOnly: true })).toMatchObject({ ids: ["mine", "a"] });
      const first = await page({ limit: 2 });
      expect(first).toMatchObject({ ids: ["mine", "b"], older: "a" });
      expect(await page({ limit: 2, before: first.rows.at(-1)!.id })).toMatchObject({ ids: ["a"], older: null });
    });

    it("filters by person, tool, place, state and time, and never reads another server", async () => {
      const soon = new Date(Date.now() + 60_000);
      await db.insert(guilds).values({ id: "888888888888888888", name: "Away", ownerId: other });
      await put({ summary: "asked there", channelId: "600000000000000001" }, { summary: "about there", targetIds: ["600000000000000001"] }, { summary: "ban", tool: "ban_user", requesterId: other }, { summary: "open", undoState: "available", undoExpiresAt: soon }, { summary: "too late", undoState: "available", undoExpiresAt: new Date(0) }, { summary: "failed", status: "failed" }, { summary: "old", createdAt: new Date(Date.now() - 8 * 86_400_000) }, { summary: "away", guildId: "888888888888888888" });
      expect((await page({}, { channelId: "600000000000000001" })).ids).toEqual(["about there", "asked there"]);
      expect((await page({}, { requesterId: other })).ids).toEqual(["ban"]);
      expect((await page({}, { tool: "ban_user" })).ids).toEqual(["ban"]);
      const undoable = await page({}, { state: "undoable" });
      expect(undoable.ids).toEqual(["open"]);
      expect(undoable.rows[0]!.undoOpen).toBe(true);
      expect((await page({}, { state: "problems" })).ids).toEqual(["failed"]);
      expect((await page()).ids).not.toContain("old");
      expect((await page({}, { days: 30 })).ids).toContain("old");
      expect((await page({}, { days: 30 })).ids).not.toContain("away");
      // somebody else's rows don't come with their name in the filter either
      expect((await page({ ownOnly: true }, { requesterId: other })).ids).toEqual([]);
      for (const column of ["input", "undo", "snapshot", "resultSummary"]) expect(undoable.rows[0]).not.toHaveProperty(column);
    });

    it("gives the words of a request to its asker, and to the server owner unless a private tool was used", async () => {
      const [secret] = [...PRIVATE_TEXT_TOOLS];
      const turn = (id: string, userId: string, tools: string[] | null) => ({ id, guildId, channelId: w.channels.general.id, userId, mode: "agent", entry: "mention", question: `words of ${id}`, tools });
      await db.insert(aiTurns).values([turn("open", other, ["warn_member"]), turn("none", other, []), turn("secret", other, ["warn_member", secret!]), turn("cutoff", other, null), turn("own", me, [secret!])]);
      const words = async (viewerId: string, serverOwner: boolean) => [...(await turnWords(db, guildId, { turnIds: ["open", "none", "secret", "cutoff", "own"], viewerId, serverOwner, privateTools: PRIVATE_TEXT_TOOLS })).keys()].sort();
      expect(await words(me, false)).toEqual(["own"]);
      expect(await words(me, true)).toEqual(["none", "open", "own"]);
      expect(await words(person(3), false)).toEqual([]);
      await db.insert(aiTurns).values({ ...turn("pressed", me, []), question: "[again] why does ice float" });
      expect((await turnWords(db, guildId, { turnIds: ["pressed"], viewerId: me, serverOwner: false, privateTools: PRIVATE_TEXT_TOOLS })).get("pressed")).toBe("why does ice float");
      await db.insert(aiTurnMessages).values([{ messageId: "700000000000000002", turnId: "open", guildId, channelId: "600000000000000001" }, { messageId: "700000000000000001", turnId: "open", guildId, channelId: "600000000000000001" }]);
      expect(await turnFacts(db, guildId, ["open", "cutoff"])).toEqual(expect.arrayContaining([
        { id: "open", userId: other, tools: ["warn_member"], messageId: "700000000000000001", messageChannelId: "600000000000000001" },
        { id: "cutoff", userId: other, tools: null, messageId: null, messageChannelId: null },
      ]));
    });

    it("lists cards that still wait and pauses that still hold", async () => {
      const card = (id: string, over: Partial<typeof aiPlans.$inferInsert> = {}) => ({ id, guildId, channelId: "600000000000000001", requesterId: other, turnId: "t", instruction: "words", steps: [{ tool: "ban_user" }, { tool: "kick_member" }], tainted: false, askedAt: 0, replyVisibility: "public", expiresAt: new Date(Date.now() + 60_000), ...over });
      await db.insert(aiPlans).values([card("waits"), card("mine", { requesterId: me }), card("over", { expiresAt: new Date(0) }), card("ran", { status: "done" })]);
      await db.insert(aiHolds).values([{ guildId, userId: other, reason: "11 bans in a minute" }, { guildId, userId: me, reason: "x", liftedAt: new Date() }]);
      expect((await waitingCards(db, guildId, { limit: 25 })).map((one) => one.id).sort()).toEqual(["mine", "waits"]);
      const [own] = await waitingCards(db, guildId, { ownerId: me, limit: 25 });
      expect(own).toMatchObject({ id: "mine", tools: ["ban_user", "kick_member"] });
      expect(own).not.toHaveProperty("instruction");
      expect(Object.fromEntries((await plansOf(db, guildId, ["waits", "over", "ran"])).map((plan) => [plan.id, plan.waitingSteps?.length ?? null]))).toEqual({ waits: 2, over: null, ran: null });
      expect(await openHolds(db, guildId)).toMatchObject([{ userId: other, reason: "11 bans in a minute" }]);
    });
  });

  it("wakes the bot on the channel both sides know", async () => {
    const words: string[] = [];
    const { unlisten } = await pool.listen(AI_WEB_CHANNEL, (word) => void words.push(word));
    const ref = await asked();
    await vi.waitFor(() => expect(words).toContain(ref.id));
    await unlisten();
  });
});
