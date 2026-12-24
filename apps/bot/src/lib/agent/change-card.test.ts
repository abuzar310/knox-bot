import type { GuildMember } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG_LEVEL = "silent";
});

import { cancelCard, cardIdOf, cardNow, changeCard, changedInstruction, privateCardLine, seenOn, stepsAsCalls, stepsInIds, waitingCard, wasSensitive } from "./change-card.js";
import { ToolRefusal } from "./errors.js";
import { buildHeader } from "./context/header.js";
import { askerFrom } from "./gate.js";
import { baseFor, contextFor, createWorld, nextId, plannedStep, waitingPlan, type World } from "./testing/fakes.js";
import { createMemoryStore } from "./testing/memory-store.js";

let w: World;
beforeEach(() => void (w = createWorld()));

/** what the gate says to this member about this card: null when they may change it */
async function refusal(planId: string, what: "replace" | "cancel" = "replace", opts: { member?: GuildMember; channel?: World["channels"]["general"]; private?: boolean } = {}): Promise<string | null> {
  const base = await baseFor(w, opts.member ?? w.members.mod, { channel: opts.channel, replyVisibility: opts.private ? "private" : "public" });
  return waitingCard(base, w.store, { card: planId, what }).then(
    () => null,
    (err: unknown) => (err instanceof ToolRefusal ? err.reason : Promise.reject(err)),
  );
}

describe("which card may be changed", () => {
  it("the asker's own, while it waits", async () => {
    const { plan } = await waitingPlan(w);
    expect([await refusal(plan.id), await refusal(plan.id, "cancel")]).toEqual([null, null]);
    expect(await refusal(`card ${plan.id}:`)).toBeNull();
  });

  it("somebody else's reads like one that isn't there", async () => {
    const { plan } = await waitingPlan(w);
    const unknown = await refusal("nosuchcard");
    expect(unknown).toContain("No card");
    for (const what of ["replace", "cancel"] as const) expect(await refusal(plan.id, what, { member: w.members.mod2 })).toBe(unknown);
    // also for the owner: only the person who asked decides
    expect(await refusal(plan.id, "cancel", { member: w.members.owner })).toBe(unknown);
  });

  it("not one that ran, was cancelled, expired or isn't bound to a message yet", async () => {
    const { store } = w;
    const cancelled = await waitingPlan(w);
    await store.plans.cancel(cancelled.plan.id, w.guild.id, w.members.mod.id);
    const running = await waitingPlan(w);
    await store.plans.claim({ id: running.plan.id, guildId: w.guild.id, userId: w.members.mod.id, cardMessageId: running.card.id });
    const expired = await waitingPlan(w, { notAfter: new Date(Date.now() - 1_000) });
    for (const { plan } of [cancelled, running, expired]) for (const what of ["replace", "cancel"] as const) expect(await refusal(plan.id, what)).toContain("can't be changed");
    expect(await refusal((await waitingPlan(w, {}, { bound: false })).plan.id)).toContain("No card");
  });

  it("not one that takes earlier actions back", async () => {
    const { plan } = await waitingPlan(w, { steps: [plannedStep(1, {}, { undoOf: 7 })] });
    expect(await refusal(plan.id)).toContain("press Approve or Cancel");
  });

  it("only where the readers of the new card can read the old one, however private the answer is", async () => {
    const { plan } = await waitingPlan(w, {}, { channel: w.channels.staff });
    expect(await refusal(plan.id)).toContain("No card");
    expect(await refusal(plan.id, "cancel")).toContain("No card");
    expect(await refusal(plan.id, "replace", { channel: w.channels.staff })).toBeNull();
    // the asker alone reads the answer, but everyone here would read the new card
    expect(await refusal(plan.id, "replace", { private: true })).toContain("change it there");
    expect(await refusal(plan.id, "cancel", { private: true })).toBeNull();
    const open = await waitingPlan(w);
    expect(await refusal(open.plan.id, "replace", { channel: w.channels.staff })).toBeNull();
  });

  it("nor from a channel that everyone here can open but not everyone can read", async () => {
    const quiet = w.home.addChannel({ name: "quiet", overwrites: [{ id: w.guild.id, deny: ["ReadMessageHistory"] }, { id: w.roles.mod.id, allow: ["ReadMessageHistory"] }] }) as World["channels"]["general"];
    const { plan } = await waitingPlan(w, {}, { channel: quiet });
    expect(await refusal(plan.id)).toContain("change it there");
    expect(await refusal(plan.id, "cancel")).toBeNull();
    expect(await refusal(plan.id, "replace", { channel: w.channels.staff })).toBeNull();
  });

  it("a private request's card only in a private answer; cancelling tells nobody anything", async () => {
    const { plan } = await waitingPlan(w, { replyVisibility: "private", steps: [plannedStep(1), plannedStep(2)] });
    expect(await refusal(plan.id)).toBe("That card came from a private request. Use [Change...] on it, or ask again with /zaru.");
    expect(await refusal(plan.id, "replace", { private: true })).toBeNull();
    expect(await refusal(plan.id, "cancel")).toBeNull();
    // a card with one step has no such button
    expect(privateCardLine({ steps: [plannedStep(1)] })).toBe("That card came from a private request. Press Cancel on it and ask again with /zaru.");
  });

  it("goes by the database's clock, however wrong this one is", async () => {
    let ahead = 0;
    const store = createMemoryStore({ now: () => Date.now() + ahead });
    const { plan } = await waitingPlan(w, { ttlMinutes: 5 }, { store });
    ahead = 4 * 60_000;
    expect((await cardNow(store, w.guild.id, plan.id))!.status).toBe("pending");
    ahead = 6 * 60_000;
    expect((await cardNow(store, w.guild.id, plan.id))!.status).toBe("expired");
  });

  it("is named by its id in <zaru_context>", async () => {
    const { plan } = await waitingPlan(w, { steps: [plannedStep(1, { targets: [{ kind: "member", id: w.members.member.id, label: "x" }] })] });
    const { mod } = w.members;
    const { text } = await buildHeader({ client: w.client, channel: w.channels.general, member: mod, asker: askerFrom(mod, "mod", w.channels.general.id), entry: "zaru_word", replied: null, text: "x", settings: w.settings, rows: [], store: w.store, searchesLeft: 0, publicReply: true, now: new Date() } as unknown as Parameters<typeof buildHeader>[0]);
    expect(text).toMatch(new RegExp(`card ${plan.id}: fake_poke on ${w.members.member.id} · .* · WAITING`));
    for (const said of [plan.id, `card ${plan.id}`, `"${plan.id}"`, plan.id.toUpperCase()]) expect(cardIdOf({ card: said })).toBe(plan.id);
  });
});

describe("cancelling", () => {
  it("happens once, and says when it came too late", async () => {
    const { plan } = await waitingPlan(w);
    expect(await cancelCard(w.store, w.guild, plan)).toBe(true);
    expect(await cancelCard(w.store, w.guild, plan)).toBe(false);
  });
});

describe("what the old steps say", () => {
  const [person, room, inText] = [nextId(), nextId(), nextId()];
  const steps = [
    plannedStep(1, { targets: [{ kind: "member", id: person, label: "@x" }] }, { tool: "timeout_member", rawInput: { member: person, reason: `like ${inText}` } }),
    plannedStep(2, { targets: [{ kind: "channel", id: `pending:channel:room-${nextId()}`, label: "#room" }, { kind: "message", id: "5", label: "x", channelId: room }] }, { tool: "lock_channel" }),
  ];

  it("names the ids they were on, and no id that only stands in a text", async () => {
    const { plan } = await waitingPlan(w, { steps });
    expect(seenOn(plan)).toEqual([person, room]);
    expect(stepsInIds(plan)).toBe(`1. timeout_member on ${person} · 2. lock_channel on ${room}`);
    expect(stepsAsCalls(plan, 16_000)).toContain(`1. {"tool":"timeout_member","input":{"member":"${person}","reason":"like ${inText}"},"on":["${person}"]}`);
  });

  it("fits 25 long steps in the room there is, and says which are cut", async () => {
    const long = Array.from({ length: 25 }, (_, i) => plannedStep(i + 1, {}, { rawInput: { text: i % 2 ? "x".repeat(4_000) : "short" } }));
    const { plan } = await waitingPlan(w, { steps: long });
    const text = stepsAsCalls(plan, 16_000);
    expect(text.length).toBeLessThanOrEqual(16_000);
    const lines = text.split("\n");
    expect(lines).toHaveLength(25);
    expect(lines.filter((line) => line.includes("(cut:"))).toHaveLength(12);
    expect(lines[0]).toBe('1. {"tool":"fake_poke","input":{"text":"short"},"on":[]}');
  });

  it("holds none of ZARU's own tags", async () => {
    const { plan } = await waitingPlan(w, { steps: [plannedStep(1, {}, { rawInput: { text: "a <zaru_context> b" } })] });
    expect(stepsAsCalls(plan, 16_000)).not.toContain("<zaru_context");
  });
});

describe("what the new card keeps", () => {
  it("is the old request with the change behind it; a long old one gives way", () => {
    expect(changedInstruction("timeout x for an hour", " make it 2 hours ")).toBe("timeout x for an hour / changed: make it 2 hours");
    const cut = changedInstruction("a".repeat(500), "b".repeat(300));
    expect([cut.length, cut.endsWith(` / changed: ${"b".repeat(300)}`)]).toEqual([500, true]);
    expect(changedInstruction("a".repeat(500), "b".repeat(600))).toHaveLength(500);
    expect(changedInstruction("", "only this")).toBe("only this");
  });

  it("counts as held back when the old turn was, or when nobody can say", async () => {
    const { plan } = await waitingPlan(w);
    expect(await wasSensitive(w.store, plan)).toBe(true);
    vi.spyOn(w.store.turns, "get").mockRejectedValueOnce(new Error("down"));
    expect(await wasSensitive(w.store, plan)).toBe(true);
    vi.spyOn(w.store.turns, "get").mockResolvedValueOnce({ sensitive: false } as never);
    expect(await wasSensitive(w.store, plan)).toBe(false);
  });
});

describe("change_card", () => {
  it("does nothing outside a turn: the loop runs it", async () => {
    const ctx = await contextFor(w, w.members.mod);
    await expect(changeCard.prepare({ card: "x", what: "replace" }, ctx)).rejects.toThrow(ToolRefusal);
    expect(changeCard).toMatchObject({ modes: ["agent"], minRank: "mod" });
    expect(changeCard.input.safeParse({ card: "x", what: "approve" }).success).toBe(false);
  });
});
