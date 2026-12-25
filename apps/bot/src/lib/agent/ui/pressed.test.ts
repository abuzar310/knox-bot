// The buttons that need no Claude: [Archive instead], [Preview restore] and [Which ones?]. Who may press them, what they
// do with the presser's rights as they are now, and that a card and its button never both happen.
import type { GuildMember, Message } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capture, storeBackup } from "../recovery/capture.js";
import { clearAgentRuntimeForTests } from "../runtime.js";
import { waitingPlan } from "../testing/fakes.js";
import { recoveryWorld, type RecoveryWorld } from "../testing/recovery-store.js";
import type { NewPlan, PlannedStep, PlanRecord } from "../types.js";
import { handleAgentButton } from "./buttons.js";
import { REPLACED } from "./cards.js";
import { replaceCard } from "./plan-edit.js";
import { CARD_GONE, resetPlansForTests } from "./plan-runner.js";
import { runPressed } from "./pressed.js";
import { resetSchedulerForTests } from "./scheduler.js";

vi.mock("../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("../tools/content/testing/settings.js")).saveInPlace }));

let w: RecoveryWorld;
beforeEach(() => {
  vi.stubEnv("AI_AGENT", "on");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  w = recoveryWorld();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetSchedulerForTests();
  resetPlansForTests();
  clearAgentRuntimeForTests();
});

const statusOf = async (id: string) => (await w.store.plans.get(w.guild.id, id))!.status;
const read = (message: Message) => message.channel.messages.fetch({ message: message.id, force: true });
const text = async (message: Message) => (await read(message)).embeds.map((embed) => embed.description).join("\n");
const buttons = async (message: Message): Promise<string[]> => (await read(message)).components.flatMap((row: any) => row.components.map((one: any) => one.customId as string));
const plansOf = (member: GuildMember) => w.store.plans.recent(w.guild.id, { requesterId: member.id, sinceMinutes: 60, limit: 20 });
/** how many cards of theirs Approve would run right now */
const approvable = async (member: GuildMember) => (await plansOf(member)).filter((plan) => plan.status === "pending" && plan.cardMessageId).length;

async function press(customId: string, member: GuildMember, message: Message): Promise<string | null> {
  const tap = w.discord.pressButton({ member, message, customId });
  await handleAgentButton(tap.interaction as never, w.client);
  return tap.seen().at(-1)?.content ?? null;
}
const stepOf = async (tool: string, input: any, member: GuildMember): Promise<PlannedStep> => {
  const { rawInput, prepared } = await w.prepare(tool, input, member);
  return { step: 1, tool, rawInput, prepared, why: "risk" };
};
/** a card of the admin's that waits, to delete a channel */
async function deleteCard(over: Partial<NewPlan> = {}, channel = w.home.addChannel({ name: "old-events", parentId: w.channels.category.id })) {
  const step = await stepOf("delete_channel", { channel: `<#${channel.id}>` }, w.members.admin);
  return { channel, ...(await waitingPlan(w, { requesterId: w.members.admin.id, steps: [step], ...over })) };
}
/** a channel only staff could see is gone, and the admin's card in #general counts it */
async function countedCard(over: Partial<NewPlan> = {}) {
  const secret = w.home.addChannel({ name: "staff-plans", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.mod.id, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
  await w.run("delete_channel", { channel: `<#${secret.id}>` }, w.members.admin);
  const step = await stepOf("restore_deleted", { what: "channel", item: "staff-plans" }, w.members.admin);
  return { secret, ...(await waitingPlan(w, { requesterId: w.members.admin.id, steps: [step], ...over })) };
}

/** a card in every state it can be in once it doesn't wait any more */
const OVER: Array<[string, (plan: PlanRecord, card: Message) => Promise<unknown>]> = [
  ["running", (plan, card) => w.store.plans.claim({ id: plan.id, guildId: w.guild.id, userId: plan.requesterId, cardMessageId: card.id })],
  [
    "done",
    async (plan, card) => {
      await w.store.plans.claim({ id: plan.id, guildId: w.guild.id, userId: plan.requesterId, cardMessageId: card.id });
      await w.store.plans.finish(plan.id, w.guild.id, "done", [{ step: 1, ok: true, line: "✅ done", actionId: null }]);
    },
  ],
  ["cancelled", (plan) => w.store.plans.cancel(plan.id, w.guild.id, plan.requesterId)],
  [
    "expired",
    async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 11 * 60_000);
    },
  ],
  [
    "replaced",
    async (plan) => {
      const { id: _id, status: _s, cardChannelId: _c, cardMessageId: _m, decidedBy: _b, decidedAt: _a, results: _r, createdAt: _d, expiresAt: _e, ...same } = plan;
      expect(await replaceCard({ guild: w.guild, channel: w.channels.general, store: w.store, old: plan, next: { ...same, id: "nextone", ttlMinutes: 10 } })).toMatchObject({ ok: true });
    },
  ],
];
afterEach(() => vi.useRealTimers());

describe("[Archive instead]", () => {
  it("hides the channel in place of deleting it, on the same card, with an Undo", async () => {
    const { channel, plan, card } = await deleteCard();
    expect(await buttons(card)).toEqual([`knox:ai:ok:${plan.id}`, `knox:ai:arch:${plan.id}`, `knox:ai:no:${plan.id}`]);
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, card)).toBeNull();
    expect(await text(card)).toMatch(new RegExp(`^Archived instead of deleted\\.\\n✅ archived <#${channel.id}>: members don't see it now, and nothing in it is gone`));
    expect(await buttons(card)).toEqual([`knox:ai:undo:p:${plan.id}`]);
    expect(w.guild.channels.cache.has(channel.id)).toBe(true);
    expect((channel as any).permissionsFor(w.members.member).has("ViewChannel")).toBe(false);
    expect(await statusOf(plan.id)).toBe("cancelled");
    // the mod log has the step like any other
    expect(w.rest.calls.some((call) => call.method === "POST" && call.route === `/channels/${w.channels.log.id}/messages` && JSON.stringify(call.body).includes("archived <#"))).toBe(true);

    expect(await press(`knox:ai:undo:p:${plan.id}`, w.members.admin, card)).toContain("Undone");
    expect((channel as any).permissionsFor(w.members.member).has("ViewChannel")).toBe(true);
    expect(await text(card)).toContain("undone by");
    expect(await buttons(card)).toEqual([]);
  });

  it("two quick taps, or Approve and Archive at once, do one thing", async () => {
    const one = await deleteCard();
    await Promise.all([press(`knox:ai:arch:${one.plan.id}`, w.members.admin, one.card), press(`knox:ai:arch:${one.plan.id}`, w.members.admin, one.card)]);
    expect((await w.store.actions.recent(w.guild.id, { limit: 20 })).filter((row) => row.tool === "archive_channel")).toHaveLength(1);
    // one that comes late leaves the result as it is
    expect(await press(`knox:ai:arch:${one.plan.id}`, w.members.admin, one.card)).toBe(CARD_GONE);
    expect(await text(one.card)).toContain("Archived instead of deleted.");

    const two = await deleteCard({}, w.home.addChannel({ name: "older" }));
    await Promise.all([press(`knox:ai:ok:${two.plan.id}`, w.members.admin, two.card), press(`knox:ai:arch:${two.plan.id}`, w.members.admin, two.card)]);
    const ran = (await w.store.actions.recent(w.guild.id, { limit: 20 })).filter((row) => row.targetIds.includes(two.channel.id) && row.status === "done").map((row) => row.tool);
    expect(ran).toHaveLength(1);
    expect(w.guild.channels.cache.has(two.channel.id)).toBe(ran[0] === "archive_channel");
  });

  it("only for the person who asked, on the card itself", async () => {
    const { plan, card } = await deleteCard();
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.owner, card)).toBe(`Only <@${w.members.admin.id}> can do this.`);
    const other = await w.channels.general.send("x");
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, other)).toContain("isn't that plan's own card");
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("with rights that changed since, nothing happens and the card still waits", async () => {
    const { channel, plan, card } = await deleteCard();
    w.home.setRoles(w.members.admin.id, [w.roles.member.id]);
    const said = await press(`knox:ai:arch:${plan.id}`, w.members.admin, card);
    expect(said).toMatch(/Your card still waits\.$/);
    expect(await statusOf(plan.id)).toBe("pending");
    expect((channel as any).permissionsFor(w.members.member).has("ViewChannel")).toBe(true);
  });

  it("what needs an OK gets a card in place of the old one: one that can be approved, never two", async () => {
    // this member loses a channel they could open by name
    const { channel, plan, card } = await deleteCard({}, w.home.addChannel({ name: "club", overwrites: [{ id: w.members.member.id, type: "member", allow: ["ViewChannel"] }] }));
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, card)).toBeNull();
    expect(await text(card)).toBe(REPLACED);
    expect(await approvable(w.members.admin)).toBe(1);
    const [next] = await plansOf(w.members.admin);
    expect(next).toMatchObject({ status: "pending", turnId: plan.turnId, steps: [{ tool: "archive_channel", why: "risk" }] });
    expect(next!.expiresAt.getTime()).toBeLessThanOrEqual(plan.expiresAt.getTime());
    const posted = await w.channels.general.messages.fetch(next!.cardMessageId!);
    expect(await buttons(posted)).toEqual([`knox:ai:ok:${next!.id}`, `knox:ai:no:${next!.id}`]);
    await press(`knox:ai:ok:${next!.id}`, w.members.admin, posted);
    expect((channel as any).permissionsFor(w.members.member).has("ViewChannel")).toBe(false);
    expect(w.guild.channels.cache.has(channel.id)).toBe(true);
  });

  it("a card that came from other people's words becomes a card again", async () => {
    const { channel, plan, card } = await deleteCard({ tainted: true, taintSources: ["messages in <#1>"] });
    await press(`knox:ai:arch:${plan.id}`, w.members.admin, card);
    const [next] = await plansOf(w.members.admin);
    expect(next).toMatchObject({ status: "pending", tainted: true, taintSources: ["messages in <#1>"], steps: [{ tool: "archive_channel", why: "tainted" }] });
    expect((channel as any).permissionsFor(w.members.member).has("ViewChannel")).toBe(true);
    expect(await approvable(w.members.admin)).toBe(1);
  });

  it("without the Admin module, or with ZARU's AI off, it says so and nothing changes", async () => {
    const { plan, card } = await deleteCard();
    w.settings.moduleFlags.admin = false;
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, card)).toContain("module is off");
    w.settings.moduleFlags.admin = true;
    vi.stubEnv("AI_AGENT", "members");
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, card)).toContain("AI is off right now");
    clearAgentRuntimeForTests();
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, card)).toContain("AI is off right now");
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it.each(OVER)("a card that is %s archives nothing", async (_state, end) => {
    const { channel, plan, card } = await deleteCard();
    await end(plan, card);
    expect(await press(`knox:ai:arch:${plan.id}`, w.members.admin, card)).toBe(CARD_GONE);
    expect((channel as any).permissionsFor(w.members.member).has("ViewChannel")).toBe(true);
    expect((await w.store.actions.recent(w.guild.id, { limit: 20 })).filter((row) => row.tool === "archive_channel")).toEqual([]);
  });
});

describe("[Which ones?]", () => {
  it("tells the person who asked, in private, and nobody else", async () => {
    const { plan, card } = await countedCard();
    expect(await buttons(card)).toContain(`knox:ai:names:${plan.id}`);
    expect(await text(card)).not.toContain("staff-plans");
    const tap = w.discord.pressButton({ member: w.members.admin, message: card, customId: `knox:ai:names:${plan.id}` });
    await handleAgentButton(tap.interaction as never, w.client);
    expect(tap.seen()).toMatchObject([{ content: "**channel:** staff-plans", alone: true }]);
    expect(await press(`knox:ai:names:${plan.id}`, w.members.owner, card)).toBe(`Only <@${w.members.admin.id}> can read this.`);
    expect(await statusOf(plan.id)).toBe("pending");
  });

  it("tells nothing once they are no staff any more", async () => {
    const { plan, card } = await countedCard();
    w.home.setRoles(w.members.admin.id, [w.roles.member.id]);
    const said = await press(`knox:ai:names:${plan.id}`, w.members.admin, card);
    expect(said).toBeTruthy();
    expect(said).not.toContain("staff-plans");
  });

  it("lists what a restore from a backup counts, by kind, without pinging or markdown", async () => {
    const hidden = [{ id: w.guild.id, deny: ["ViewChannel" as const] }, { id: w.roles.zaru.id, allow: ["ViewChannel" as const] }];
    const rooms = ["a_secret_room", "@everyone"].map((name) => w.home.addChannel({ name, overwrites: hidden }));
    const server = { client: w.client, guild: w.guild, settings: w.settings };
    await storeBackup(server, await capture(server, { newPictures: 0 }), { kind: "daily", createdBy: null });
    for (const room of rooms) await w.guild.channels.delete(room.id);
    const { plan, card } = await waitingPlan(w, { requesterId: w.members.owner.id, steps: [await stepOf("backup", { action: "restore", note: "", backup: "", what: "missing", only: [] }, w.members.owner)] });
    expect(await press(`knox:ai:names:${plan.id}`, w.members.owner, card)).toMatch(/^\*\*channel:\*\* (a\\_secret\\_room, @everyone|@everyone, a\\_secret\\_room)$/);
  });

  it.each(OVER)("a card that is %s tells nothing", async (_state, end) => {
    const { plan, card } = await countedCard();
    await end(plan, card);
    expect(await press(`knox:ai:names:${plan.id}`, w.members.admin, card)).toBe(CARD_GONE);
  });
});

describe("[Preview restore]", () => {
  async function note(channels = 2) {
    const rooms = Array.from({ length: channels }, (_, i) => w.home.addChannel({ name: `room-${i}` }));
    const server = { client: w.client, guild: w.guild, settings: w.settings };
    const row = await storeBackup(server, await capture(server, { newPictures: 0 }), { kind: "daily", createdBy: null });
    for (const room of rooms) await w.guild.channels.delete(room.id);
    return { row, id: `knox:ai:bk:${row.id}`, message: await w.channels.log.send("the note") };
  }

  it("opens a card of whoever presses, and Approve brings it back", async () => {
    const { id, message } = await note();
    expect(await press(id, w.members.admin, message)).toMatch(/^This is what would come back\. Only you can approve it: https:/);
    const [plan] = await plansOf(w.members.admin);
    expect(plan).toMatchObject({ status: "pending", channelId: w.channels.log.id, steps: [{ tool: "backup", why: "risk" }] });
    const card = await w.channels.log.messages.fetch(plan!.cardMessageId!);
    expect(await text(card)).toContain("bring back 2 channels from backup");
    expect(await press(`knox:ai:ok:${plan!.id}`, w.members.owner, card)).toContain("Only");
    await press(`knox:ai:ok:${plan!.id}`, w.members.admin, card);
    expect(w.guild.channels.cache.filter((one) => one.name.startsWith("room-")).size).toBe(2);
    // and then there is nothing left to preview
    expect(await press(id, w.members.admin, message)).toContain("nothing is gone");
  });

  it("a second tap leads to the card that waits, and somebody else gets their own", async () => {
    const { id, message } = await note();
    await Promise.all([press(id, w.members.admin, message), press(id, w.members.admin, message)]);
    expect(await approvable(w.members.admin)).toBe(1);
    expect(await press(id, w.members.admin, message)).toMatch(/^Your card for that still waits: https:/);
    await press(id, w.members.owner, message);
    expect([await approvable(w.members.admin), await approvable(w.members.owner)]).toEqual([1, 1]);
  });

  it("only for admins, within their limits, and only for a backup of this server", async () => {
    const { id, message } = await note(6);
    expect(await press(id, w.members.mod, message)).toBeTruthy();
    expect(await plansOf(w.members.mod)).toEqual([]);
    expect(await press(id, w.members.admin, message)).toContain("The server owner can do it");
    expect(await plansOf(w.members.admin)).toEqual([]);
    expect(await press(id, w.members.owner, message)).toContain("Only you can approve it");
    expect(await press("knox:ai:bk:999", w.members.owner, message)).toContain("There is no backup #999");
    expect(await press("knox:ai:bk:x", w.members.owner, message)).toContain("Something went wrong");
  });

  it("a card that can't be posted or bound leaves nothing that could be approved", async () => {
    const { id, message } = await note();
    vi.spyOn(w.store.plans, "setCard").mockRejectedValue(new Error("no connection"));
    expect(await press(id, w.members.admin, message)).toBe("I couldn't post the card in this channel. Nothing ran.");
    expect(await approvable(w.members.admin)).toBe(0);
    expect((await plansOf(w.members.admin)).map((plan) => plan.status)).toEqual(["cancelled"]);
  });
});

describe("runPressed", () => {
  it("runs a harmless step at once as the presser, and refuses one that isn't there", async () => {
    const channel = w.home.addChannel({ name: "quiet" });
    const run = (tool: string) => runPressed({ client: w.client, guild: w.guild, channel: w.channels.general, presserId: w.members.admin.id, tool, input: { channel: `<#${channel.id}>`, archived: true, reason: "" }, instruction: "a button" });
    expect(await run("archive_channel")).toMatchObject({ state: "done", executed: { ok: true, undoable: true } });
    const [row] = await w.store.actions.recent(w.guild.id, { limit: 1 });
    expect(row).toMatchObject({ requesterId: w.members.admin.id, tool: "archive_channel", planId: null });
    expect(await run("no_such_tool")).toMatchObject({ state: "refused" });
  });
});
