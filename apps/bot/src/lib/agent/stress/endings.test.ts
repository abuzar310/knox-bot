// Turns, cards and mass jobs when the bot goes down, comes back, hears a message twice, or Discord is busy while an
// answer is being written.
import { REST, type GuildMember } from "discord.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const claude = vi.hoisted(() => {
  process.env.AI_SPEND_FILE = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-stress-endings-${process.pid}.json`;
  process.env.LOG_LEVEL = "silent";
  delete process.env.AI_AGENT;
  return { request: vi.fn(), ask: vi.fn() };
});
vi.mock("../../claude.js", async (original) => ({ ...(await original<typeof import("../../claude.js")>()), claudeToolRequest: claude.request, askClaude: claude.ask }));

import type { ClaudeToolRequest } from "../../claude.js";
import { catchUpRecentPrefix } from "../../prefix-message.js";
import { forgetAnswersForTests, hasRunningTurn, loadAgentTurn, stopRunningTurns } from "../entry.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { createWorld, type World } from "../testing/fakes.js";
import { calls, says, scriptedClaude, toolUse } from "../testing/fake-claude.js";
import { AGENT_TOOLS } from "../tools/index.js";
import { toolWorld, type ToolWorld } from "../tools/members/testing/world.js";
import { resetTurnsForTests } from "../turn.js";
import type { AnyAgentTool, PlannedStep, ToolRegistry } from "../types.js";
import { handleAgentButton } from "../ui/buttons.js";
import { recoverAfterRestart } from "../ui/recover.js";
import { deliver, runAsk, slashAsk, write } from "./doors.js";
import { LIMIT, newProcess, pause, postCard, press, registryOf, seeded, useRuntime, within } from "./harness.js";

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
  claude.ask.mockReset().mockResolvedValue({ text: "from the chat before" });
});
function fresh(): void {
  newProcess();
  resetTurnsForTests();
  forgetAnswersForTests();
}
afterEach(() => {
  fresh();
  clearAgentRuntimeForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  claude.request.mockReset();
});
const over = async <T>(work: Promise<T>, ms = 600_000, step = 250): Promise<T> => {
  expect(await within(work, ms, step)).toBe(true);
  return work;
};
const say = async (w: World, member: GuildMember, words: string) => deliver(w.client, await write(w.home, member, w.channels.general, words));

const massStep = async (w: ToolWorld): Promise<PlannedStep> => {
  const newbie = w.home.addRole({ name: "Newbie", position: 1 }).id;
  for (let i = 0; i < 60; i++) w.home.addMember({ username: `crowd${i}`, joinedAt: Date.now() - 3_600_000 - i });
  const made = await w.prepare("mass_role", { role: `<@&${newbie}>`, action: "add", joined_within_hours: 24, account_younger_than_days: 0, has_role: "", lacks_role: "", no_roles: false, no_avatar: false, include_bots: false, members: [], limit: 500 }, w.members.admin);
  return { step: 1, tool: "mass_role", rawInput: made.rawInput, prepared: made.prepared, why: "risk" };
};
const cardOf = async (w: ToolWorld, message: { channelId: string; id: string }) =>
  (await (w.client.rest as unknown as { request: (o: unknown) => Promise<unknown> }).request({ method: "GET", fullRoute: `/channels/${message.channelId}/messages/${message.id}` })) as { embeds: Array<{ title?: string; description?: string }>; components: unknown[] };

describe("the bot goes down", () => {
  it("while a mass job runs: nothing starts after that, and the card says how far it got", async () => {
    const w = toolWorld();
    useRuntime(w.store, registry);
    const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await massStep(w)]);
    const work = handleAgentButton(press(w, w.members.admin, message, `knox:ai:ok:${plan.id}`).interaction, w.client);
    await vi.advanceTimersByTimeAsync(4_000);
    const roles = () => w.rest.calls.filter((c) => c.method === "PUT" && /\/roles\//.test(c.route)).length;
    expect(roles()).toBeGreaterThan(3);
    await over(stopRunningTurns(), 2_500, 50);
    const at = roles();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(roles()).toBe(at);
    await over(work);
    const stored = (await w.store.plans.get(w.guild.id, plan.id))!;
    // a mass step that was stopped half-way counts as done, for as many as it reached
    expect(stored.status).not.toBe("running");
    const card = await cardOf(w, message);
    expect(card.embeds[0]!.title).not.toBe("Working on it…");
    const row = (await w.store.actions.recent(w.guild.id, { planId: plan.id, limit: 1 }))[0]!;
    expect(row.undoState).toBe("available");
  }, LIMIT);

  it("then takes no Approve any more: the card still waits after the restart", async () => {
    const w = toolWorld();
    useRuntime(w.store, registry);
    const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await massStep(w)]);
    await over(stopRunningTurns(), 2_500, 50);
    const late = press(w, w.members.admin, message, `knox:ai:ok:${plan.id}`);
    await over(handleAgentButton(late.interaction, w.client));
    expect(late.said).toHaveLength(1);
    expect((await w.store.plans.get(w.guild.id, plan.id))!.status).toBe("pending");
  }, LIMIT);

  it("in the middle of a card, and its last words are lost: the next start closes the card", async () => {
    const w = toolWorld();
    useRuntime(w.store, registry);
    const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await massStep(w)]);
    void handleAgentButton(press(w, w.members.admin, message, `knox:ai:ok:${plan.id}`).interaction, w.client);
    await vi.advanceTimersByTimeAsync(4_000);
    // as client.destroy() leaves it: every request fails from now on
    const rest = w.client.rest as unknown as { request: unknown };
    const real = rest.request;
    rest.request = async () => {
      throw new Error("Expected token to be set for this request, but none was present");
    };
    await over(stopRunningTurns(), 2_500, 50);
    await vi.advanceTimersByTimeAsync(6_000);
    fresh();
    rest.request = real;
    await over(recoverAfterRestart(w.client, new Date(Date.now() + 1)));
    const card = await cardOf(w, message);
    expect(card.embeds[0]!.title).not.toBe("Working on it…");
  }, LIMIT);
});

describe("a stop word", () => {
  it("also ends the card its writer approved", async () => {
    const w = toolWorld();
    useRuntime(w.store, registry);
    claude.request.mockImplementation(scriptedClaude([says("Nothing to stop.")]).request);
    const { plan, message } = await postCard(w, w.channels.staff, w.members.admin.id, [await massStep(w)]);
    const work = handleAgentButton(press(w, w.members.admin, message, `knox:ai:ok:${plan.id}`).interaction, w.client);
    await vi.advanceTimersByTimeAsync(4_000);
    await over(say(w, w.members.admin, "zaru ruk ja"));
    await over(work, 5_000);
    expect((await w.store.plans.get(w.guild.id, plan.id))!.status).not.toBe("running");
    expect(claude.request).not.toHaveBeenCalled();
  }, LIMIT);
});

describe("a message that comes twice", () => {
  it("live and from the catch-up at once, in either order: one answer", async () => {
    for (const first of ["live", "catch-up"] as const) {
      fresh();
      const w = createWorld();
      useRuntime(w.store, registry);
      claude.request.mockReset().mockImplementation(async (req: ClaudeToolRequest) => {
        await pause(2_000);
        return scriptedClaude([says("At ten.")]).request(req);
      });
      const message = await write(w.home, w.members.member, w.channels.general, "zaru when does it open tomorrow?");
      Object.assign(w.channels.general, { lastMessageId: message.id });
      const live = () => deliver(w.client, message);
      const replay = () => catchUpRecentPrefix(w.client);
      const both = first === "live" ? [live(), replay()] : [replay(), pause(30).then(live)];
      await over(Promise.all(both));
      expect(claude.request, first).toHaveBeenCalledTimes(1);
      expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(false);
    }
  }, LIMIT);
});

describe("settings that aren't in memory yet", () => {
  it("two messages while they load get one turn at most, and nothing hangs", async () => {
    const w = createWorld();
    useRuntime(w.store, registry);
    claude.request.mockImplementation(async (req: ClaudeToolRequest) => {
      await pause(2_000);
      return scriptedClaude([says("At ten.")]).request(req);
    });
    const config = w.client.guildConfig as unknown as { peek: (id: string) => unknown; get: (id: string) => Promise<unknown> };
    const [peek, get] = [config.peek, config.get];
    let loaded = false;
    config.peek = (id) => (loaded ? peek(id) : undefined);
    config.get = async (id) => {
      await pause(900);
      loaded = true;
      return get(id);
    };
    const slash = slashAsk(w.client, w.members.member, w.channels.general, "when?");
    await over(Promise.all([say(w, w.members.member, "zaru when does it open?"), say(w, w.members.member, "zaru and when does it close?"), runAsk(w.client, slash)]));
    expect(claude.request).toHaveBeenCalledTimes(1);
    expect(slash.shown.every((m) => m.content !== "thinking…")).toBe(true);
    expect(hasRunningTurn(w.guild.id, w.members.member.id)).toBe(false);
  }, LIMIT);
});

describe("Discord is busy while an answer is written", () => {
  for (const [name, bad] of [["429s", 429], ["502s", 502]] as const) {
    it(`${name}: the whole answer ends up in the channel, once`, async () => {
      const w = createWorld();
      useRuntime(w.store, registry);
      const random = seeded(17);
      let on = false;
      const answer = w.client.rest.request as unknown as (o: unknown) => Promise<unknown>;
      const rest = new REST({
        makeRequest: (async (url: string, init: { method: string; body?: string }) => {
          const at = new URL(url);
          const reply = (status: number, body: unknown, headers = {}) => (status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }));
          if (on && random() < 0.4) return reply(bad, { message: "no", retry_after: 0.4, global: false }, bad === 429 ? { "retry-after": "0.4", "x-ratelimit-scope": "user" } : {});
          const got = await answer({ method: init.method, fullRoute: at.pathname.replace(/^\/api\/v10/, ""), body: init.body ? JSON.parse(init.body) : undefined, query: at.searchParams });
          return got === undefined ? reply(204, null) : reply(200, got);
        }) as never,
      }).setToken("test");
      (w.client as unknown as { rest: REST }).rest = rest;
      const words = "The gates open at ten, the music starts at eleven and the last bus leaves at two.";
      for (let round = 0; round < 6; round++) {
        claude.request.mockImplementation(async (req: ClaudeToolRequest) => {
          for (let n = 10; n < words.length; n += 10) {
            req.onText?.("", words.slice(0, n));
            await pause(700);
          }
          return scriptedClaude([says(words)]).request(req);
        });
        on = false;
        const question = await write(w.home, w.members.member, w.channels.general, "zaru when does it open?");
        w.rest.clear();
        on = true;
        await over(deliver(w.client, question));
        on = false;
        const shown = (await rest.get(`/channels/${w.channels.general.id}/messages`, { query: new URLSearchParams({ limit: "50" }) })) as Array<{ id: string; author: { id: string }; content: string }>;
        const mine = shown.filter((m) => m.author.id === w.discord.botId && BigInt(m.id) > 0n).slice(0, round + 1);
        expect(mine.map((m) => m.content), `round ${round}`).toEqual(Array.from({ length: round + 1 }, () => words));
        await vi.advanceTimersByTimeAsync(61_000);
      }
    }, LIMIT);
  }
});

describe("a staff order and its card through the doors", () => {
  it("stays whole when the bot goes down between the order and the tap", async () => {
    const w = createWorld();
    useRuntime(w.store, registry);
    claude.request.mockImplementation(scriptedClaude([calls(toolUse("kick_member", { member: `<@${w.members.member.id}>`, reason: "" })), says("On the card.")]).request);
    await over(say(w, w.members.mod, `zaru please kick <@${w.members.member.id}> for me`));
    const [plan] = await w.store.plans.recent(w.guild.id, { requesterId: w.members.mod.id, sinceMinutes: 5, limit: 5 });
    await over(stopRunningTurns(), 2_500, 50);
    fresh();
    await over(recoverAfterRestart(w.client, new Date(Date.now() + 1)));
    expect((await w.store.plans.get(w.guild.id, plan!.id))!.status).toBe("pending");
  }, LIMIT);
});
