// Starting the AI: what is loaded when, what a failure leaves behind, and what of the AI keeps running beside the
// entry points (its buttons and its jobs).
import fs from "node:fs";
import path from "node:path";
import { applyMigrations, createDb, guilds, reminders } from "@knox/db";
import { sql } from "drizzle-orm";
import type { Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-init-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  return { tools: null as null | unknown[], files: [] as string[], sweep: vi.fn(), prune: vi.fn(), button: vi.fn() };
});
// the factories run when something imports the file, so they show what was loaded
const noting = vi.hoisted(() => (name: string) => async (original: () => Promise<unknown>) => {
  loaded.files.push(name);
  return original() as Promise<object>;
});
vi.mock("./registry.js", noting("registry"));
vi.mock("./store-db.js", noting("store-db"));
vi.mock("./turn.js", noting("turn"));
vi.mock("./rest-guard.js", noting("rest-guard"));
vi.mock("./tools/index.js", async (original) => {
  loaded.files.push("tools");
  const real = await original<typeof import("./tools/index.js")>();
  return {
    get AGENT_TOOLS() {
      return loaded.tools ?? real.AGENT_TOOLS;
    },
  };
});
vi.mock("./ui/expiry.js", () => (loaded.files.push("expiry"), { sweepExpiredPlans: loaded.sweep }));
vi.mock("./retention.js", () => ({ pruneAgentData: loaded.prune }));
vi.mock("./ui/buttons.js", () => (loaded.files.push("buttons"), { handleAgentButton: loaded.button }));

import { handleKnoxButton } from "../../interactions/components.js";
import { tick } from "../../jobs.js";
import { logger } from "../../logger.js";
import { agentReady } from "./entry.js";
import { initAgentRuntime, recoverAgent } from "./init.js";
import { agentRuntime, clearAgentRuntimeForTests, setAgentRuntime } from "./runtime.js";
import { createWorld, fakeTool, type World } from "./testing/fakes.js";
import { snowflake } from "./testing/ids.js";
import { REMINDER_DM_CHANNEL } from "./tools/read/self.js";
import type { AgentStore, AnyAgentTool, NewActionRow, NewPlan, NewTurn } from "./types.js";
import { resetSchedulerForTests } from "./ui/scheduler.js";

const SRC = path.join(import.meta.dirname, "../..");
let w: World;
let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.stubEnv("AI_AGENT", "");
  vi.stubEnv("AI_PROVIDER", "");
  w = createWorld();
  errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const mock of [loaded.sweep, loaded.prune, loaded.button]) mock.mockReset();
  loaded.tools = null;
  loaded.files.length = 0;
  clearAgentRuntimeForTests();
});

describe("what the bot loads by itself", () => {
  /** every file reached by static imports from the bot's start file and its modules */
  function reached(): string[] {
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, names, from] of fs.readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:([^;"']*?)\s+from\s+)?["'](\.[^"']+)["']/gm)) {
        const braces = /^\{([\s\S]*)\}$/.exec(names?.trim() ?? "");
        // only types: gone once compiled
        if (braces && braces[1]!.split(",").every((name) => !name.trim() || name.trim().startsWith("type "))) continue;
        visit(path.resolve(path.dirname(file), from!.replace(/\.js$/, ".ts")));
      }
    };
    visit(path.join(SRC, "index.ts"));
    for (const name of fs.readdirSync(path.join(SRC, "modules"))) visit(path.join(SRC, "modules", name, "index.ts"));
    return [...seen].map((file) => path.relative(SRC, file).replaceAll(path.sep, "/"));
  }

  it("is only the AI's switches and its door", () => {
    const files = reached();
    expect(files).toContain("modules/admin/events/assistant.ts");
    expect(files).toContain("interactions/components.ts");
    // audit.ts and sanitize.ts are small helpers the actions from before the AI share
    expect(files.filter((file) => file.startsWith("lib/agent/")).sort()).toEqual(["lib/agent/audit.ts", "lib/agent/entry.ts", "lib/agent/flags.ts", "lib/agent/runtime.ts", "lib/agent/sanitize.ts"]);
  });

  it("asks init.ts for nothing before the runtime is wanted", async () => {
    vi.stubEnv("AI_AGENT", "off");
    expect(await initAgentRuntime(w.client)).toBe(false);
    vi.stubEnv("AI_AGENT", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(await initAgentRuntime(w.client)).toBe(false);
    expect(loaded.files).toEqual([]);
    expect(agentRuntime()).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
});

describe("starting", () => {
  it("sets the runtime and counts what Discord refuses", async () => {
    const before = w.client.rest.listenerCount("response");
    expect(await initAgentRuntime(w.client)).toBe(true);
    expect(agentReady()).toBe(true);
    expect(agentRuntime()!.registry.all().length).toBeGreaterThan(70);
    expect(w.client.rest.listenerCount("response")).toBe(before + 1);
    expect(loaded.files).toContain("turn");
    expect(errors).not.toHaveBeenCalled();
  });

  it("starts for one kind of turn as well", async () => {
    vi.stubEnv("AI_AGENT", "members");
    expect(await initAgentRuntime(w.client)).toBe(true);
    expect(agentReady()).toBe(true);
  });

  /** asked once: what the database says later is for the tests below */
  const failsWith = async (words: RegExp) => {
    expect(await initAgentRuntime(w.client, [])).toBe(false);
    expect(agentRuntime()).toBeNull();
    expect(agentReady()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(1);
    const { err } = errors.mock.calls[0]![0] as { err: Error };
    expect(err.message).toMatch(words);
  };

  it("says to migrate when the tables are missing", async () => {
    vi.spyOn(w.client.db, "execute").mockRejectedValue(Object.assign(new Error('relation "ai_turns" does not exist'), { code: "42P01" }));
    await failsWith(/run pnpm db:migrate/);
  });

  it("doesn't start without a database", async () => {
    w.db.failing.on = true;
    await failsWith(/did not answer/);
  });

  it("doesn't wait forever for a silent database", async () => {
    // the files are loaded by now, so only the question to the database waits
    await initAgentRuntime(w.client);
    clearAgentRuntimeForTests();
    vi.useFakeTimers();
    vi.spyOn(w.client.db, "execute").mockReturnValue(new Promise(() => undefined) as never);
    const starting = failsWith(/did not answer/);
    await vi.advanceTimersByTimeAsync(20_000);
    vi.useRealTimers();
    await starting;
  });

  it("starts later when the database wasn't there yet, and says so once", async () => {
    await initAgentRuntime(w.client);
    clearAgentRuntimeForTests();
    vi.useFakeTimers();
    w.db.failing.on = true;
    const starting = initAgentRuntime(w.client);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(agentReady()).toBe(false);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]![1]).toMatch(/starts once the database answers/);
    w.db.failing.on = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    vi.useRealTimers();
    expect(await starting).toBe(true);
    expect(agentReady()).toBe(true);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("stops asking when the tables turn out to be missing", async () => {
    const asked = vi
      .spyOn(w.client.db, "execute")
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockRejectedValue(Object.assign(new Error('relation "ai_turns" does not exist'), { code: "42P01" }));
    expect(await initAgentRuntime(w.client, [1])).toBe(false);
    expect(asked).toHaveBeenCalledTimes(2);
    expect((errors.mock.calls.at(-1)![0] as { err: Error }).err.message).toMatch(/run pnpm db:migrate/);
  });

  it("doesn't start when the store can't be built", async () => {
    const store = await import("./store-db.js");
    vi.spyOn(store, "createDbStore").mockImplementation(() => {
      throw new Error("aiTurns is not a table");
    });
    await failsWith(/aiTurns/);
  });

  it("stops at a broken tool here, and goes on without it in the live bot", async () => {
    const good = fakeTool();
    loaded.tools = [good, fakeTool({ name: "Not A Name" })];
    await failsWith(/is invalid/);
    errors.mockClear();
    vi.stubEnv("NODE_ENV", "production");
    expect(await initAgentRuntime(w.client)).toBe(true);
    expect(agentRuntime()!.registry.all().map((tool) => tool.name)).toEqual([good.name]);
  });

  it("doesn't start with no usable tool", async () => {
    loaded.tools = [];
    await failsWith(/no usable AI tool/);
  });

  const SERVER = process.env.TEST_DATABASE_URL;
  it.skipIf(!SERVER)("tells missing tables from a database that is down", async () => {
    // the server's own database has none of the bot's tables
    const { db, pool } = createDb(SERVER!);
    w.client.db = db;
    await failsWith(/run pnpm db:migrate/);
    await pool.end();
  });
});

const newPlan = (over: Partial<NewPlan> = {}): NewPlan => ({ id: "p1", guildId: w.guild.id, channelId: w.channels.general.id, requesterId: w.members.admin.id, turnId: "t1", instruction: "ban them", steps: [], tainted: false, taintSources: [], askedAt: Date.now(), attachments: [], replyVisibility: "public", ttlMinutes: 10, ...over });
const newTurn = (over: Partial<NewTurn> = {}): NewTurn => ({ id: "t1", guildId: w.guild.id, channelId: w.channels.general.id, userId: w.members.mod.id, mode: "agent", entry: "zaru_word", parentTurnId: null, question: "lock this", ...over });
const newAction = (over: Partial<NewActionRow> = {}): NewActionRow => ({ guildId: w.guild.id, channelId: w.channels.general.id, turnId: "t1", planId: null, step: 1, tool: "lock_channel", requesterId: w.members.mod.id, approverId: null, input: {}, summary: "Lock #general", risk: "notice", status: "running", error: null, resultSummary: null, undo: null, auditReason: "ZARU AI", targetIds: [], createdIds: [], ...over });

describe("answers a restart cut off", () => {
  const LINE = "A restart interrupted this. Ask again.";
  const button = (customId: string) => ({ type: 1, components: [{ type: 2, style: 2, label: "Press", custom_id: customId }] });
  let store: AgentStore;
  let tables: typeof import("./store-db.js").agentTables;

  // imported here, so that the tests above still see what loads these files
  beforeEach(async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    store = w.store;
    const [{ createRegistry }, { AGENT_TOOLS }, { agentTables }] = await Promise.all([import("./registry.js"), import("./tools/index.js"), import("./store-db.js")]);
    tables = agentTables;
    setAgentRuntime({ registry: createRegistry(AGENT_TOOLS as readonly AnyAgentTool[], { env: {} }), store });
  });
  afterEach(() => resetSchedulerForTests());

  /** what ZARU had posted for turn t1 when the process ended */
  const posted = async (content: string, over: { mode?: "agent" | "answer"; components?: unknown[]; embeds?: unknown[] } = {}): Promise<Message> => {
    const { mode = "agent", components = [button("knox:ai:stop:t:t1")], embeds = [] } = over;
    const id = w.home.addMessage(w.channels.general.id, { authorId: w.discord.botId, content, components, embeds } as never);
    await store.turns.start(newTurn({ mode }));
    w.db.rows.set(tables.aiTurns, [{ turnId: "t1", mode, guildId: w.guild.id, channelId: w.channels.general.id, messageId: id }]);
    return w.channels.general.messages.fetch(id);
  };
  const recovered = async (message: Message) => {
    w.rest.clear();
    await recoverAgent(w.client, new Date(Date.now() + 1_000));
    return w.rest.calls.filter((c) => c.method === "PATCH" && c.route.endsWith(`/messages/${message.id}`)).map((c) => c.body);
  };

  it("say so, with the steps that ran and their Undo", async () => {
    const message = await posted("-# Looking things up…");
    const undo = { tool: "lock_channel", data: {}, summary: "Unlock #general", fidelity: "full" as const };
    const ran = await store.actions.record(newAction({ undo }));
    await store.actions.finish(ran, w.guild.id, { status: "done", error: null, resultSummary: "ok", undo, createdIds: [], snapshot: null });
    await store.actions.record(newAction({ step: 2, tool: "slowmode", summary: "Slow #general down" }));
    // what a card did is on the card
    await store.actions.record(newAction({ step: 3, planId: "p1", summary: "Ban @x" }));

    const [body, ...more] = await recovered(message);
    expect(more).toEqual([]);
    expect(body.content).toBe(LINE);
    const { description } = body.embeds[0];
    expect(description).toContain("1. ✅ Lock #general");
    expect(description).toMatch(/2\. ❔ Slow #general down.*may or may not/);
    expect(description).not.toContain("Ban @x");
    expect(body.components[0].components.map((c: any) => c.custom_id)).toEqual(["knox:ai:undo:t:t1"]);
  });

  it("keep the part that was written", async () => {
    const [body] = await recovered(await posted("Black holes are places where\n-# …", { mode: "answer", components: [] }));
    expect(body).toMatchObject({ content: `Black holes are places where\n-# ${LINE}`, embeds: [], components: [] });
  });

  it("leave a message alone that had become a card", async () => {
    expect(await recovered(await posted("", { components: [button("knox:ai:ok:p1")], embeds: [{ type: "rich", title: "Approve?" }] }))).toEqual([]);
  });

  it("leave a message alone that had become an answer with steps", async () => {
    expect(await recovered(await posted("Set.", { mode: "answer", components: [], embeds: [{ type: "rich", title: "Done" }] }))).toEqual([]);
  });

  it("don't keep the cards from being closed when they can't be looked up", async () => {
    vi.spyOn(w.client.db, "select").mockImplementation(() => {
      throw new Error("the database is down");
    });
    const closed = vi.spyOn(store.plans, "failInterrupted");
    await recoverAgent(w.client, new Date());
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("aren't asked for while the AI didn't start", async () => {
    clearAgentRuntimeForTests();
    const asked = vi.spyOn(w.client.db, "select");
    await recoverAgent(w.client, new Date());
    expect(asked).not.toHaveBeenCalled();
  });

  const SERVER = process.env.TEST_DATABASE_URL;
  it.skipIf(!SERVER)("are found in the real tables: started before this run, not ended, and posted", async () => {
    const name = `zaru_init_${process.pid}_${Date.now()}`;
    const admin = createDb(SERVER!);
    await admin.db.execute(sql.raw(`create database ${name}`));
    const url = new URL(SERVER!);
    url.pathname = `/${name}`;
    const own = createDb(url.href);
    try {
      await applyMigrations(url.href);
      await own.db.insert(guilds).values({ id: w.guild.id, name: "Home", ownerId: w.guild.ownerId });
      store = (await import("./store-db.js")).createDbStore(own.db);
      setAgentRuntime({ registry: agentRuntime()!.registry, store });
      w.client.db = own.db;
      const live = async (id: string): Promise<Message> => {
        const messageId = w.home.addMessage(w.channels.general.id, { authorId: w.discord.botId, content: "-# Looking things up…", components: [button(`knox:ai:stop:t:${id}`)] } as never);
        await store.turns.start(newTurn({ id }));
        await store.turns.linkMessages(id, w.guild.id, w.channels.general.id, [messageId]);
        return w.channels.general.messages.fetch(messageId);
      };
      const cut = await live("cut");
      const ended = await live("ended");
      await store.turns.finish("ended", w.guild.id, { status: "answered", answer: "ok", model: null, requests: 1, tools: [], webSearches: 0, costUsd: 0, tainted: false, sensitive: false, planId: null, ms: 1 });
      await store.turns.start(newTurn({ id: "silent" }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const startedAt = new Date();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const fresh = await live("fresh");

      w.rest.clear();
      await recoverAgent(w.client, startedAt);
      const edited = w.rest.calls.filter((c) => c.method === "PATCH").map((c) => c.route.split("/").at(-1));
      expect(edited).toEqual([cut.id]);
      expect(edited).not.toContain(ended.id);
      expect(edited).not.toContain(fresh.id);
      expect(await store.turns.get(w.guild.id, "cut")).toMatchObject({ status: "failed" });
      expect((await store.turns.get(w.guild.id, "fresh"))!.status).toBeUndefined();
    } finally {
      await own.pool.end();
      await admin.db.execute(sql.raw(`drop database ${name} with (force)`));
      await admin.pool.end();
    }
  }, 60_000);
});

describe("the AI's buttons", () => {
  const press = (customId: string, guild: unknown) => {
    const reply = vi.fn(async (_body: { content: string; ephemeral?: boolean }) => undefined);
    return { reply, interaction: { customId, guild, guildId: (guild as { id: string } | null)?.id ?? null, reply } as never };
  };

  it("work in a DM, where every other button is for servers only", async () => {
    await initAgentRuntime(w.client);
    const lift = press("knox:ai:lift:1", null);
    await handleKnoxButton(lift.interaction, w.client);
    expect(loaded.button).toHaveBeenCalledWith(lift.interaction, w.client);
    const other = press("knox:ticket:open", null);
    await handleKnoxButton(other.interaction, w.client);
    expect(other.reply.mock.calls[0]![0].content).toBe("Server only.");
  });

  it("say so while the AI is off, without loading it", async () => {
    vi.stubEnv("AI_AGENT", "off");
    const old = press("knox:ai:ok:abc", w.guild);
    await handleKnoxButton(old.interaction, w.client);
    expect(old.reply.mock.calls[0]![0]).toMatchObject({ content: expect.stringMatching(/AI is off/), ephemeral: true });
    expect(loaded.files).toEqual([]);
  });
});

describe("cards from before AI_AGENT=members", () => {
  const step = (tool: string, over: object = {}) => ({ step: 1, tool, rawInput: {}, prepared: { summary: tool }, why: "risk", ...over }) as never;
  /** null: it goes on to the card's own code */
  const approve = async (id: string): Promise<string | null> => {
    loaded.button.mockReset();
    const reply = vi.fn(async (_body: { content: string; ephemeral?: boolean }) => undefined);
    await handleKnoxButton({ customId: `knox:ai:ok:${id}`, guild: w.guild, guildId: w.guild.id, reply } as never, w.client);
    if (loaded.button.mock.calls.length) return null;
    expect(reply.mock.calls[0]![0].ephemeral).toBe(true);
    return reply.mock.calls[0]![0].content;
  };

  beforeEach(async () => {
    await initAgentRuntime(w.client);
    setAgentRuntime({ registry: agentRuntime()!.registry, store: w.store });
    await w.store.plans.create(newPlan({ id: "staff", steps: [step("ban_user"), step("my_reminders", { step: 2 })] }));
    await w.store.plans.create(newPlan({ id: "undo", steps: [step("lock_channel", { undoOf: 7 })] }));
    await w.store.plans.create(newPlan({ id: "own", steps: [step("my_reminders")] }));
  });

  it("do no staff work any more", async () => {
    expect(await approve("staff")).toBeNull();
    vi.stubEnv("AI_AGENT", "members");
    expect(await approve("staff")).toMatch(/does no staff work right now/);
  });

  it("still take changes back, set a member's own things and can be cancelled", async () => {
    vi.stubEnv("AI_AGENT", "members");
    expect(await approve("undo")).toBeNull();
    expect(await approve("own")).toBeNull();
    // gone: the card's own code says so
    expect(await approve("nothing")).toBeNull();
    for (const id of ["knox:ai:no:staff", "knox:ai:undo:t:t1", "knox:ai:stop:t:t1"]) {
      loaded.button.mockReset();
      await handleKnoxButton({ customId: id, guild: w.guild, guildId: w.guild.id } as never, w.client);
      expect(loaded.button).toHaveBeenCalledTimes(1);
    }
  });
});

describe("the AI's jobs", () => {
  beforeEach(() => {
    // the other jobs have nothing to do in this world, and some of its stand-ins refuse them
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.spyOn(logger, "info").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", () => Promise.reject(new Error("no network in tests")));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("send a reminder by DM when it was set for one", async () => {
    const reminder = (id: number, channelId: string) => ({ id, guildId: w.guild.id, channelId, userId: w.members.member.id, text: "drink water", fireAt: new Date() });
    w.db.rows.set(reminders, [reminder(1, REMINDER_DM_CHANNEL)]);
    vi.spyOn(w.client.db, "delete").mockReturnValue({ where: () => ({ returning: async () => [{ id: 1 }] }) } as never);
    await tick(w.client);
    expect(w.discord.dmsTo(w.members.member.id)).toEqual([expect.objectContaining({ content: "Reminder: drink water", body: expect.objectContaining({ allowed_mentions: { parse: [] } }) })]);
    expect(w.discord.postsIn(w.channels.general.id)).toEqual([]);

    // closed DMs lose the reminder, and nothing else
    w.rest.fail("POST", /^\/channels\/\d+\/messages$/, 50007);
    await expect(tick(w.client)).resolves.toBeUndefined();
  });

  it("close old cards only while the AI runs", async () => {
    await tick(w.client);
    expect(loaded.sweep).not.toHaveBeenCalled();
    expect(loaded.files).not.toContain("expiry");
    await initAgentRuntime(w.client);
    await tick(w.client);
    expect(loaded.sweep).toHaveBeenCalledWith(w.client);
  });

  it("clear old records once a day, also with the AI off", async () => {
    vi.stubEnv("AI_AGENT", "off");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2031, 0, 5, 23, 50) });
    await tick(w.client);
    await tick(w.client);
    expect(loaded.prune).toHaveBeenCalledTimes(1);
    expect(loaded.prune).toHaveBeenCalledWith(w.client.db);
    vi.setSystemTime(Date.UTC(2031, 0, 6, 0, 1));
    await tick(w.client);
    expect(loaded.prune).toHaveBeenCalledTimes(2);
  });

  it("go on without a job that doesn't end, and start it again only after it has", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: Date.UTC(2031, 0, 7, 0, 1) });
    let end = (): void => undefined;
    loaded.prune.mockImplementationOnce(() => new Promise<void>((resolve) => (end = resolve)));
    const first = tick(w.client);
    await vi.waitFor(() => expect(loaded.prune).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(61_000);
    await first;
    expect(errors).toHaveBeenCalledWith({ job: "AI records" }, expect.stringContaining("doesn't end"));
    const again = async () => {
      vi.setSystemTime(Date.now() + 61 * 60_000);
      await tick(w.client);
    };
    await again();
    expect(loaded.prune).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.UTC(2031, 0, 8, 0, 0));
    end();
    await vi.advanceTimersByTimeAsync(0);
    await again();
    expect(loaded.prune).toHaveBeenCalledTimes(2);
  });

  it("try again the same day when the old records couldn't be cleared", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2031, 0, 9, 0, 1) });
    loaded.prune.mockRejectedValueOnce(new Error("the database is down"));
    await tick(w.client);
    // not on every tick
    await tick(w.client);
    expect(loaded.prune).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.UTC(2031, 0, 9, 1, 2));
    await tick(w.client);
    await tick(w.client);
    expect(loaded.prune).toHaveBeenCalledTimes(2);
    vi.setSystemTime(Date.UTC(2031, 0, 9, 12, 0));
    await tick(w.client);
    expect(loaded.prune).toHaveBeenCalledTimes(2);
  });
});
