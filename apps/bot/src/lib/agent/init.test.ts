// Starting the AI: what is loaded when, what a failure leaves behind, and what of the AI keeps running beside the
// entry points (its buttons and its jobs).
import fs from "node:fs";
import path from "node:path";
import { createDb, reminders } from "@knox/db";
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
import { REMINDER_DM_CHANNEL } from "./tools/read/self.js";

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
    await failsWith(/table ai_turns is missing: run pnpm db:migrate/);
  });

  it("names the table that is missing after an update", async () => {
    vi.spyOn(w.client.db, "execute")
      .mockResolvedValueOnce([] as never)
      .mockRejectedValue(Object.assign(new Error('relation "ai_policies" does not exist'), { code: "42P01" }));
    await failsWith(/table ai_policies is missing: run pnpm db:migrate/);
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
    await failsWith(/table ai_turns is missing: run pnpm db:migrate/);
    await pool.end();
  });
});

it("closes what a restart cut off only when the AI runs", async () => {
  const closed = vi.spyOn(w.store.turns, "failInterrupted");
  await recoverAgent(w.client, new Date());
  expect(closed).not.toHaveBeenCalled();
  setAgentRuntime({ registry: null as never, store: w.store });
  await recoverAgent(w.client, new Date());
  expect(closed).toHaveBeenCalledTimes(1);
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
