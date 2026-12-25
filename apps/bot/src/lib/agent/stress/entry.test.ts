// Turns through the real entry points: crowds, one impatient person, and something going wrong, being stopped or the bot
// going down at every single operation of a turn. Whatever happens, the person and the server get their place back.
import type { GuildMember, GuildTextBasedChannel } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-stress-entry-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { request: vi.fn(), ask: vi.fn() };
});
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), claudeToolRequest: claude.request, askClaude: claude.ask }));

import { ClaudeError, type ClaudeToolRequest } from "../../claude.js";
import { hasRunningTurn, loadAgentTurn, stopRunningTurns, forgetAnswersForTests } from "../entry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../runtime.js";
import { withAnswerLimit } from "../store-db.js";
import { createWorld, type World } from "../testing/fakes.js";
import { calls, says, scriptedClaude, toolUse, type ScriptedReply } from "../testing/fake-claude.js";
import { createMemoryStore } from "../testing/memory-store.js";
import { AGENT_TOOLS } from "../tools/index.js";
import { resetTurnsForTests } from "../turn.js";
import type { AgentStore, AnyAgentTool, ToolRegistry } from "../types.js";
import { deliver, runAsk, slashAsk, write } from "./doors.js";
import { LIMIT, SCALE, newProcess, pause, registryOf, seeded, slowRest, towns, within, wrapStore } from "./harness.js";

let registry: ToolRegistry;
beforeAll(async () => {
  registry = registryOf(AGENT_TOOLS as readonly AnyAgentTool[]);
  await loadAgentTurn();
}, 60_000);
beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  for (const name of ["AI_AGENT", "AI_PROVIDER", "GEMINI_API_KEY", "OPENAI_API_KEY", "AI_HOME_GUILDS", "AI_AGENT_GUILDS"]) vi.stubEnv(name, "");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  fresh();
});
function fresh(): void {
  newProcess();
  resetTurnsForTests();
  forgetAnswersForTests();
  claude.request.mockReset();
  claude.ask.mockReset().mockResolvedValue({ text: "from the chat before" });
}
afterEach(() => {
  fresh();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const answers = (...replies: ScriptedReply[]) => claude.request.mockImplementation(scriptedClaude(replies).request);
/** Claude for any number of turns: it thinks for a while and answers */
const serves = (reply: (req: ClaudeToolRequest) => ScriptedReply, ms: () => number) =>
  claude.request.mockImplementation(async (req: ClaudeToolRequest) => {
    await pause(ms());
    return scriptedClaude([reply(req)]).request(req);
  });
const over = async <T>(work: Promise<T>, ms = 600_000): Promise<T> => {
  expect(await within(work, ms, 250)).toBe(true);
  return work;
};

describe("a crowd at the real doors", () => {
  it("is served or told, and leaves every place free", async () => {
    const random = seeded(31);
    const { discord, towns: list } = towns(5, { mods: 5, people: 40 * SCALE, rooms: 4 });
    slowRest(discord, random, { maxMs: 40, failShare: 0.02 });
    const store = wrapStore(createMemoryStore(), async (_n, run) => {
      await pause(random() * 20);
      if (random() < 0.02) throw new Error("the database is away");
      return run();
    });
    setAgentRuntime({ registry, store });
    serves(() => (random() < 0.1 ? new ClaudeError("overloaded", "busy") : says("Here you go.")), () => random() * 3_000);
    const people = list.flatMap((t) => [...t.mods, ...t.people].map((m, i) => ({ t, m, room: t.rooms[i % t.rooms.length]!, slash: i % 3 === 0 })));
    for (let round = 0; round < 2; round++) {
      await over(
        Promise.all(
          people.map(async ({ t, m, room, slash }) => {
            await pause(random() * 2_000);
            if (slash) return runAsk(discord.client, slashAsk(discord.client, m, room, "who won?")).catch(() => undefined);
            const message = await write(t.server, m, room, "zaru who won the match yesterday?").catch(() => null);
            if (message) await deliver(discord.client, message).catch(() => undefined);
          }),
        ),
      );
      await vi.advanceTimersByTimeAsync(61_000);
    }
    expect(claude.request.mock.calls.length).toBeGreaterThan(20);
    expect(people.filter(({ m }) => hasRunningTurn(m.guild.id, m.id))).toEqual([]);
    // every place is free again: as many turns as fit start at once
    serves(() => says("ok"), () => 1_000);
    for (const t of list) {
      claude.request.mockClear();
      const two = t.mods.slice(0, 2).map((m) => runAsk(discord.client, slashAsk(discord.client, m, t.rooms[0]!, "still there?")).catch(() => undefined));
      const three = t.people.slice(0, 3).map((m) => runAsk(discord.client, slashAsk(discord.client, m, t.rooms[1]!, "still there?")).catch(() => undefined));
      await vi.advanceTimersByTimeAsync(900);
      await over(Promise.all([...two, ...three]));
      expect(claude.request.mock.calls.length).toBeGreaterThanOrEqual(3);
    }
  }, LIMIT);
});

describe("one impatient person", () => {
  for (const who of ["member", "mod"] as const) {
    it(`gets one turn for five questions within a second, and the next one after it (${who})`, async () => {
      const w = createWorld();
      setAgentRuntime({ registry, store: w.store });
      serves(() => says("Here you go."), () => 4_000);
      const member = w.members[who];
      const doors: Array<() => Promise<void>> = [
        async () => deliver(w.client, await write(w.home, member, w.channels.general, "zaru who won yesterday?")),
        async () => runAsk(w.client, slashAsk(w.client, member, w.channels.general, "who won?")),
        async () => deliver(w.client, await write(w.home, member, w.channels.general, `<@${w.discord.botId}> who won?`)),
        async () => deliver(w.client, await write(w.home, member, w.channels.general, `guys <@${w.discord.botId}> knows who won?`)),
        async () => runAsk(w.client, slashAsk(w.client, member, w.channels.general, "really, who won?")),
      ];
      for (let first = 0; first < doors.length; first++) {
        claude.request.mockClear();
        const five = [...doors.slice(first), ...doors.slice(0, first)].map(async (door, i) => {
          await pause(i * 200);
          await door();
        });
        await over(Promise.all(five));
        expect(claude.request).toHaveBeenCalledTimes(1);
        expect(hasRunningTurn(w.guild.id, member.id)).toBe(false);
        await vi.advanceTimersByTimeAsync(61_000);
      }
      // all of them in the very same moment
      claude.request.mockClear();
      await over(Promise.all(doors.map((door) => door())));
      expect(claude.request).toHaveBeenCalledTimes(1);
    }, LIMIT);
  }
});

// ───────────────────────────────────────────────────────────── every operation of a turn

type Kind = { name: string; member: (w: World) => GuildMember; script: (w: World) => ScriptedReply[]; go: (w: World, m: GuildMember, room: GuildTextBasedChannel) => Promise<unknown> };
const typed = (words: string) => async (w: World, m: GuildMember, room: GuildTextBasedChannel) => deliver(w.client, await write(w.home, m, room, words));
const lock = (w: World) => calls(toolUse("lock_channel", { channel: `<#${w.channels.general.id}>`, locked: true, reason: "" }));
const KINDS: Kind[] = [
  { name: "a member's question", member: (w) => w.members.member, script: () => [says("It opens at ten.")], go: typed("zaru when does it open?") },
  { name: "a slash command", member: (w) => w.members.member, script: () => [says("It opens at ten.")], go: (w, m, room) => runAsk(w.client, slashAsk(w.client, m, room, "when?")) },
  { name: "a staff order", member: (w) => w.members.mod, script: (w) => [lock(w), says("Locked.")], go: typed("zaru please lock it now, they are fighting") },
  { name: "a staff order with a card", member: (w) => w.members.mod, script: (w) => [calls(toolUse("kick_member", { member: `<@${w.members.member.id}>`, reason: "" })), says("On the card.")], go: (w, m, room) => typed(`zaru please kick <@${w.members.member.id}> for me`)(w, m, room) },
  { name: "a scam sweep", member: (w) => w.members.mod, script: () => [], go: typed("zaru delete all the scam images here") },
];

type Trouble = "error" | "throw" | "silence" | "stop" | "down";
/** a turn in which operation `at` (a database call, a Discord request) goes wrong, or meets a stop word or a shutdown */
async function turnWith(kind: Kind, at: number, trouble: Trouble): Promise<{ w: World; count: number; ended: boolean; what: string }> {
  fresh();
  const w = createWorld();
  const { store } = w;
  const member = kind.member(w);
  let count = 0;
  let what = "";
  let off = false;
  let beside: Promise<unknown> = Promise.resolve();
  const around = (name: string, run: () => Promise<unknown>, silent: boolean): Promise<unknown> => {
    if (off || ++count !== at) return run();
    what = name;
    if (trouble === "stop") beside = typed("zaru ruk ja")(w, member, w.channels.general);
    if (trouble === "down") beside = stopRunningTurns();
    if (trouble === "throw") throw new Error("broken");
    if (trouble === "error") return Promise.reject(new Error("no answer"));
    // discord.js gives up on a silent Discord by itself; the database client doesn't
    if (trouble === "silence" && silent) return new Promise(() => undefined);
    return run();
  };
  const broken: AgentStore = withAnswerLimit(wrapStore(store, (name, run) => (trouble === "throw" ? Promise.resolve().then(() => around(name, run, true)) : around(name, run, true))), 15_000);
  setAgentRuntime({ registry, store: broken });
  const db = w.client.db as unknown as { select: (...a: unknown[]) => { from: (t: unknown) => unknown } };
  const select = db.select.bind(db);
  db.select = (...args) => {
    const chain = select(...args) as any;
    const pass = (inner: any): any =>
      new Proxy(inner, {
        get(target, name) {
          if (name === "then") return (ok: never, bad: never) => around("client.db", () => new Promise((resolve, reject) => target.then(resolve, reject)), true).then(ok, bad);
          return (...a: unknown[]) => pass(target[name](...a));
        },
      });
    return pass(chain);
  };
  const rest = w.client.rest as unknown as { request: (o: { method: string; fullRoute: string }) => Promise<unknown> };
  const real = rest.request;
  answers(...kind.script(w));
  const room = w.channels.general;
  const watched = rest.request;
  rest.request = (o) => around(`${o.method} ${o.fullRoute}`, () => real(o), false);
  const work = kind.go(w, member, room).catch(() => undefined);
  const ended = await within(work, 400_000, 500);
  await within(beside, 20_000);
  rest.request = watched;
  off = true;
  return { w, count, ended, what };
}

describe("every operation of a turn", () => {
  for (const kind of KINDS) {
    for (const trouble of ["error", "silence", "stop", "down"] as const) {
      it(`${kind.name}: ${trouble}`, async () => {
        vi.stubEnv("AI_ANSWERS_PER_GUILD", "1");
        vi.stubEnv("AI_AGENT_TURNS_PER_GUILD", "1");
        const whole = await turnWith(kind, 0, trouble);
        expect(whole.ended).toBe(true);
        if (process.env.STRESS_REPORT) console.log("OPS", kind.name, whole.count, claude.request.mock.calls.length, JSON.stringify(whole.w.rest.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.route.replace(/\d{17,20}/g, "…")}`)));
        expect(whole.count).toBeGreaterThan(4);
        const stuck: string[] = [];
        for (let at = 1; at <= whole.count; at++) {
          const { w, ended, what } = await turnWith(kind, at, trouble);
          const spot = `${at}/${whole.count} ${what.replace(/\d{17,20}/g, "…")}`;
          const member = kind.member(w);
          if (!ended) stuck.push(`${spot}: never ended`);
          else if (hasRunningTurn(w.guild.id, member.id)) stuck.push(`${spot}: still counted as running`);
          if (!ended) continue;
          // the only place of this server is free: someone else of the same kind gets it
          resetTurnsForTests();
          await vi.advanceTimersByTimeAsync(61_000);
          claude.request.mockClear();
          answers(says("next"));
          setAgentRuntime({ registry, store: w.store });
          const other = member.id === w.members.mod.id ? w.members.mod2 : w.members.vip;
          await over(typed("zaru what time is it over there?")(w, other, w.channels.general));
          if (claude.request.mock.calls.length !== 1) stuck.push(`${spot}: its place is still taken`);
        }
        expect(stuck).toEqual([]);
      }, LIMIT);
    }
  }
});
