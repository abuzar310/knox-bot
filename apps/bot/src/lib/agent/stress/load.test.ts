// Many people at once, through the real claude.ts and its ledger, with a stand-in for the SDK that is slow and fails
// now and then: what everyone gets, how much runs side by side, and what a day may cost.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  const file = `${process.env.TMPDIR ?? process.env.TEMP ?? "/tmp"}/zaru-stress-${process.pid}-${Date.now()}.json`;
  process.env.AI_SPEND_FILE = file;
  process.env.ANTHROPIC_API_KEY = "test-key";
  return { file, stream: null as null | ((params: any, options: any) => unknown) };
});
vi.mock("@anthropic-ai/sdk", async (original) => {
  const actual = await original<typeof import("@anthropic-ai/sdk")>();
  class FakeAnthropic extends actual.default {
    constructor(options: any) {
      super(options);
      (this as any).beta = { messages: { stream: (params: any, opts: any) => sdk.stream!(params, opts) } };
    }
  }
  return { ...actual, default: FakeAnthropic, Anthropic: FakeAnthropic };
});

import Anthropic from "@anthropic-ai/sdk";
import type { GuildMember, GuildTextBasedChannel } from "discord.js";
import { rmSync } from "node:fs";
import { logger } from "../../../logger.js";
import { callCostUsd, claudeSpendToday, modelFor, webSearchCostUsd } from "../../claude.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { fakeStream, message, says, text, toolUse, type BetaMessage } from "../testing/fake-claude.js";
import { createMemoryStore } from "../testing/memory-store.js";
import { LIMIT, SCALE, askZaru, newProcess, pause, seeded, slowRest, towns, useRuntime, within, wrapStore, type Asked } from "./harness.js";

let random: () => number;
/** what the fake API billed, and how many requests were open at once */
let api: { billed: number; calls: number; open: number; most: number };

function serve(reply: (params: any) => BetaMessage | Error, opts: { maxMs: number }): void {
  sdk.stream = (params, options) => {
    const listeners: Array<[string, any]> = [];
    const stream: any = {
      currentMessage: undefined,
      on(event: string, listener: any) {
        listeners.push([event, listener]);
        return stream;
      },
      async finalMessage() {
        api.calls++;
        api.most = Math.max(api.most, ++api.open);
        try {
          await Promise.race([pause(random() * opts.maxMs), new Promise((_r, reject) => options.signal?.addEventListener("abort", () => reject(new Anthropic.APIUserAbortError()), { once: true }))]);
          const answer = reply(params);
          if (!(answer instanceof Error)) {
            const usage = answer.usage as any;
            api.billed += callCostUsd(params.model, answer.model, usage) + webSearchCostUsd(usage.server_tool_use?.web_search_requests ?? 0);
          }
          const inner = fakeStream(answer);
          for (const [event, listener] of listeners) inner.on(event, listener);
          return await inner.finalMessage();
        } finally {
          api.open--;
        }
      },
    };
    return stream;
  };
}
/** everything at once, on the fake clock */
async function all<T>(work: Array<Promise<T>>): Promise<T[]> {
  const together = Promise.all(work);
  expect(await within(together, 600_000, 20)).toBe(true);
  return together;
}
const spent = () => claudeSpendToday().usd;
const day = Date.UTC(2031, 0, 1);
let days = 0;

const ENV = ["AI_ANSWERS_PER_GUILD", "AI_ANSWERS_PER_HOST", "AI_AGENT_TURNS_PER_GUILD", "AI_CHANNEL_ANSWERS_PER_MIN", "AI_HOME_GUILDS", "AI_DAILY_BUDGET_USD", "AI_WEB", "AI_MEMBER_DAILY_ANSWERS"];
beforeEach(() => {
  random = seeded(7);
  api = { billed: 0, calls: 0, open: 0, most: 0 };
  newProcess();
  // every test has a day of its own, so each starts with an unspent ledger
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: day + ++days * 86_400_000 + 3_600_000 });
  process.env.AI_WEB = "off";
  for (const level of ["info", "warn", "error", "debug"] as const) vi.spyOn(logger, level).mockImplementation(() => undefined);
});
afterEach(() => {
  for (const key of ENV) delete process.env[key];
  clearAgentRuntimeForTests();
  newProcess();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => rmSync(sdk.file, { force: true }));

const failures = () => [
  new Anthropic.RateLimitError(429, { error: { message: "rate limited" } }, "rate limited", new Headers()),
  new Anthropic.InternalServerError(529, { error: { message: "overloaded" } }, "overloaded", new Headers()),
  new Anthropic.APIConnectionError({ message: "connection reset" }),
];
const lastRole = (params: any): string => (Array.isArray(params.messages.at(-1).content) ? (params.messages.at(-1).content[0]?.type ?? "") : "");

describe("many people at once", () => {
  it("answers or tells everyone, keeps to the slots, and frees every slot", async () => {
    const { discord, towns: list } = towns(5, { mods: 5, people: 40 * SCALE, rooms: 4 });
    slowRest(discord, random, { maxMs: 8, failShare: 0.02 });
    const store = wrapStore(createMemoryStore(), async (_name, run) => (await pause(random() * 5), run()));
    const registry = useRuntime(store);
    process.env.AI_CHANNEL_ANSWERS_PER_MIN = "10000";
    serve((params) => {
      if (random() < 0.1) return failures()[Math.floor(random() * 3)]!;
      if (params.tools.length > 0 && lastRole(params) !== "tool_result" && random() < 0.5) return message([text("let me see"), toolUse("lock_channel", { channel: "here", locked: true, reason: "" })]);
      return says("Here you go.");
    }, { maxMs: 40 });

    const askers: Array<[GuildMember, GuildTextBasedChannel]> = list.flatMap((t) => [...t.mods, ...t.people].map((m, i): [GuildMember, GuildTextBasedChannel] => [m, t.rooms[i % t.rooms.length]!]));
    expect(askers.length).toBeGreaterThanOrEqual(200);
    const once = (m: GuildMember, c: GuildTextBasedChannel): Promise<Asked> => askZaru({ discord, store, registry, member: m, channel: c, words: "zaru, lock this channel please" });
    const first = await all(askers.map(([m, c]) => once(m, c)));
    // 8 answers on the host, 2 staff turns in each of the 5 servers
    expect(first.filter((a) => a.ok).length).toBe(8 + 10);
    expect(first.every((a) => a.ok || a.reason === "busy")).toBe(true);
    expect(first.every((a) => a.ok || a.message)).toBe(true);
    expect(api.most).toBeLessThanOrEqual(18);
    for (const a of first) if (a.ok) expect(a.result.text.length).toBeGreaterThan(0);

    // staff turns really wrote something, answers never did
    const ran = first.flatMap((a) => (a.ok ? a.result.executed : []));
    expect(ran.filter((e) => e.ok).length).toBeGreaterThan(0);
    expect(discord.rest.writes(/\/permissions\//).length).toBeGreaterThan(0);

    // the ones who heard "busy" ask again until they had a turn
    let waiting = askers.filter((_a, i) => !first[i]!.ok);
    for (let round = 0; waiting.length && round < 400; round++) {
      const next = await all(waiting.map(([m, c]) => once(m, c)));
      waiting = waiting.filter((_a, i) => !next[i]!.ok);
    }
    expect(waiting).toEqual([]);
    expect(api.open).toBe(0);
    expect(spent()).toBeCloseTo(api.billed, 6);
    // and nothing is held afterwards
    const after = await all(list.flatMap((t) => t.mods.slice(0, 2).map((m) => once(m, t.rooms[0]!))));
    expect(after.every((a) => a.ok)).toBe(true);
  }, LIMIT);
});

describe("what a day costs", () => {
  /** everyone asks at once, again and again, until nobody gets a turn */
  async function untilRefused(budget: string, opts: { perGuild: number; web?: boolean }) {
    process.env.AI_DAILY_BUDGET_USD = budget;
    process.env.AI_ANSWERS_PER_GUILD = process.env.AI_ANSWERS_PER_HOST = process.env.AI_AGENT_TURNS_PER_GUILD = String(opts.perGuild);
    process.env.AI_CHANNEL_ANSWERS_PER_MIN = process.env.AI_MEMBER_DAILY_ANSWERS = "100000";
    const { discord, towns: list } = towns(4, { mods: 10, people: 40, rooms: 1 });
    const store = createMemoryStore();
    const registry = useRuntime(store);
    // every answer costs as much as it can: all the output tokens, and a prompt as long as was sent
    let dearest = 0;
    serve((params) => {
      const input = Math.ceil(JSON.stringify([params.system, params.tools, params.messages]).length / 4);
      const answer = message([text("x")], { model: params.model, usage: { input_tokens: input, output_tokens: params.max_tokens } });
      dearest = Math.max(dearest, callCostUsd(params.model, params.model, answer.usage as any));
      return answer;
    }, { maxMs: 10 });
    const people = list.flatMap((t) => [...t.mods, ...t.people].map((m) => [m, t.rooms[0]!] as const));
    let refused = 0;
    for (let round = 0; round < 60 && refused < 3; round++) {
      const got = await all(people.map(([member, channel]) => askZaru({ discord, store, registry, member, channel, words: "hello" })));
      refused = got.some((a) => a.ok && a.result.status === "answered") ? 0 : refused + 1;
    }
    expect(refused).toBe(3);
    return { dearest, limit: Number(budget) };
  }

  it("stops at the staff reserve when many turns start together", async () => {
    const { dearest, limit } = await untilRefused("5", { perGuild: 200 });
    expect(spent()).toBeCloseTo(api.billed, 6);
    expect(spent()).toBeGreaterThan(limit * 0.8);
    // the estimate counts what is still running, so the one call that crosses the line is all there is above it
    expect(spent()).toBeLessThanOrEqual(limit * 0.85 + dearest);
  }, LIMIT);

  it("keeps a guest server near its own small cap while its answers run side by side", async () => {
    const { discord, towns: list } = towns(2, { mods: 1, people: 60, rooms: 1 });
    process.env.AI_HOME_GUILDS = list[0]!.guild.id;
    process.env.AI_CHANNEL_ANSWERS_PER_MIN = "10000";
    const store = createMemoryStore();
    const registry = useRuntime(store);
    const each = { input_tokens: 1_000, output_tokens: 900 };
    serve((params) => message([text("x")], { model: params.model, usage: each }), { maxMs: 5 });
    const guest = list[1]!;
    for (let round = 0; round < 40; round++) await all(guest.people.map((member) => askZaru({ discord, store, registry, member, channel: guest.rooms[0]!, words: "hello" })));
    const one = callCostUsd(modelFor("answer"), modelFor("answer"), each);
    const { costUsd } = await store.turns.guildToday(guest.guild.id);
    expect(costUsd).toBeGreaterThanOrEqual(0.2);
    expect(costUsd).toBeLessThanOrEqual(0.2 + 3 * one);
  }, LIMIT);

  it("counts one member's answers, and never more than the running ones past the cap", async () => {
    process.env.AI_MEMBER_DAILY_ANSWERS = "5";
    process.env.AI_CHANNEL_ANSWERS_PER_MIN = "10000";
    const { discord, towns: list } = towns(1, { mods: 1, people: 1 });
    const store = wrapStore(createMemoryStore(), async (_n, run) => (await pause(random() * 4), run()));
    const registry = useRuntime(store);
    serve(() => says("x"), { maxMs: 5 });
    const town = list[0]!;
    let answered = 0;
    for (let round = 0; round < 6; round++) {
      const got = await all(Array.from({ length: 10 }, () => askZaru({ discord, store, registry, member: town.people[0]!, channel: town.rooms[0]!, words: "hello" })));
      answered += got.filter((a) => a.ok).length;
    }
    expect(answered).toBeGreaterThanOrEqual(5);
    expect(answered).toBeLessThanOrEqual(5 + 2);
  }, LIMIT);
});
