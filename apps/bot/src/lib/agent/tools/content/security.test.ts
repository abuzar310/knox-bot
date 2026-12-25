import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ButtonInteraction, TextChannel } from "discord.js";
import { rememberChannelLock } from "../../../../modules/moderation/lib/lockdown.js";
import { resetBatchStateForTests, withGuildJob } from "../../batch.js";
import { createRegistry } from "../../registry.js";
import { clearAgentRuntimeForTests, setAgentRuntime } from "../../runtime.js";
import { approvePlan } from "../../ui/plan-runner.js";
import { CONTENT_TOOLS } from "./index.js";
import { contentWorld, perform, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";
import { memoryTables } from "./testing/tables.js";

vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));

let w: ContentWorld;
/** a public channel this mod can't manage, though ZARU can */
let news: TextChannel;
beforeEach(() => {
  w = contentWorld();
  w.home.setPerms(w.roles.mod.id, ["ManageGuild", "ManageChannels", "ManageRoles", "ManageMessages"]);
  news = w.home.addChannel({ name: "news", overwrites: [{ id: w.roles.mod.id, deny: ["ManageRoles"] }] }) as TextChannel;
});
afterEach(() => {
  clearAgentRuntimeForTests();
  vi.useRealTimers();
});

const act = (action: string, over: object = {}) => ({ action, hours: 0, reason: "", ...over });
const locks = () => w.rest.writes(/\/permissions\//).filter((c) => c.body);
const recorded = () => w.live().moderation.lockdownChannelIds;
const isOpen = (id: string) => w.guild.channels.cache.get(id)!.permissionsFor(w.roles.member)!.has("SendMessages");

describe("a lockdown", () => {
  it("by a mod runs at once, skips and lists the channels they can't manage", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("lockdown", { reason: "raid" }));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true, lowers: false }, text: "raid" });
    expect(done.prepared.warnings).toEqual([expect.stringContaining(`<#${news.id}>`)]);
    expect(done.outcome!.summary).toContain(`<#${news.id}>`);
    expect(isOpen(w.channels.general.id)).toBe(false);
    expect(isOpen(news.id)).toBe(true);
    expect(recorded()).toContain(w.channels.general.id);
    expect(recorded()).not.toContain(news.id);
    for (const call of locks()) expect(call.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.mod.id}.*raid`));
  });

  it("hides the name of a skipped channel the asker can't see", async () => {
    const open = w.home.addChannel({ name: "hidden", overwrites: [{ id: w.roles.mod.id, deny: ["ViewChannel"] }] });
    const [warning] = (await step(w, "security_action", w.members.mod, act("lockdown"))).warnings!;
    expect(warning).not.toContain(open.id);
    expect(warning).toContain("1 more");
  });

  it("ended needs an admin and a card, which says who can write where again", async () => {
    await perform(w, "security_action", w.members.mod, act("lockdown"));
    expect(await refusal(w, "security_action", w.members.mod, act("end_lockdown"))).toMatch(/admin/);
    const done = await perform(w, "security_action", w.members.admin, act("end_lockdown"));
    expect(done.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, access: expect.arrayContaining([`@everyone can now send messages in <#${w.channels.general.id}>`]) } });
    expect(isOpen(w.channels.general.id)).toBe(true);
    expect(recorded()).toEqual([]);
    expect(await refusal(w, "security_action", w.members.admin, act("end_lockdown"))).toMatch(/No lockdown/);
  });

  it("undone opens only the channels it locked, for an admin, on a card", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("lockdown"));
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false, error: expect.stringContaining("admin") });
    // someone else's channel is in the record too
    w.live().moderation.lockdownChannelIds.push(news.id);
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("confirm");
    expect(isOpen(w.channels.general.id)).toBe(true);
    expect(recorded()).toEqual([news.id]);
  });

  it("leaves a channel alone while ZARU logs there or in one of its threads", async () => {
    w.live().logChannelId = w.threads.open.id;
    const done = await perform(w, "security_action", w.members.admin, act("lockdown"));
    expect(done.prepared.warnings).toEqual([expect.stringContaining(`<#${w.channels.general.id}>`)]);
    expect(isOpen(w.channels.general.id)).toBe(true);
    expect(recorded()).not.toContain(w.channels.general.id);
    expect(recorded()).toContain(news.id);
  });

  it("opens exactly the channels its card was made for, also those the card only counts", async () => {
    const more = Array.from({ length: 9 }, (_, i) => w.home.addChannel({ name: `room-${i}` }).id);
    await perform(w, "security_action", w.members.admin, act("lockdown"));
    const all = [...recorded()];
    const spare = all.pop()!;
    w.live().moderation.lockdownChannelIds = all;
    const swap = () => {
      w.live().moderation.lockdownChannelIds = [...all.slice(0, -1), spare];
    };
    const other = await perform(w, "security_action", w.members.admin, act("end_lockdown"), {}, swap);
    expect(other.prepared.effect!.access).toHaveLength(8);
    expect(other.prepared.effect!.access.at(-1)).toMatch(/more changes\)$/);
    expect(other.prepared.effect!.access.join()).not.toContain(all.at(-1));
    expect(other.executed.ok).toBe(false);
    expect(more.filter(isOpen)).toEqual([]);
    // asked again, the card is for these and they open
    expect((await perform(w, "security_action", w.members.admin, act("end_lockdown"))).executed.ok).toBe(true);
    expect(isOpen(spare)).toBe(true);
  });

  it("says through which roles people can still write, on the card and when it is done", async () => {
    const { member, vip, mod, zaru } = w.roles;
    const otherBot = w.home.addRole({ name: "Other bot", position: 1, botId: w.members.bot.id });
    const closed = { id: w.guild.id, deny: ["ViewChannel"] as const };
    const sees = { id: zaru.id, allow: ["ViewChannel"] as const };
    const room = (name: string, ...overwrites: Array<{ id: string; allow?: readonly string[]; deny?: readonly string[] }>) => w.home.addChannel({ name, overwrites: overwrites as never }).id;
    // open to everyone and to a role by itself; the lockdown takes away only the first
    const chat = room("chat", { id: member.id, allow: ["SendMessages"] });
    const lounge = room("vip-lounge", closed, sees, { id: vip.id, allow: ["ViewChannel", "SendMessages"] }, { id: mod.id, allow: ["ViewChannel"] });
    const hidden = room("hidden", closed, sees, { id: member.id, allow: ["ViewChannel", "SendMessages"] });
    // neither staff, nor a bot, nor a channel ZARU can't see itself
    room("mod-room", { id: w.guild.id, deny: ["SendMessages"] }, { id: mod.id, allow: ["SendMessages"] }, { id: otherBot.id, allow: ["SendMessages"] });
    const unseen = room("unseen", closed, { id: vip.id, allow: ["ViewChannel", "SendMessages"] });
    const done = await perform(w, "security_action", w.members.mod, act("lockdown"));
    const line = `<@&${member.id}>, <@&${vip.id}> can still write in <#${chat}>, <#${lounge}>, 1 more: a lockdown only covers @everyone`;
    expect(done.prepared).toMatchObject({ risk: "low", warnings: [expect.stringContaining(`<#${news.id}>`), `${line}.`] });
    expect(done.outcome!.summary).toContain(line);
    expect(done.outcome!.summary).not.toContain(hidden);
    expect(done.outcome!.summary).not.toContain(unseen);
    expect([isOpen(chat), isOpen(w.channels.general.id)]).toEqual([true, false]);
    // the next one has nothing of its own left to lock
    w.home.setOverwrites(news.id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toBe(`A lockdown is already on. ${line}.`);
  });

  it("says why there is nothing to lock on a server that is open through a role", async () => {
    for (const { id } of [w.channels.general, news]) w.home.setOverwrites(id, [{ id: w.guild.id, deny: ["SendMessages"] }]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toMatch(/nothing to lock/);
    w.home.setOverwrites(news.id, [{ id: w.guild.id, deny: ["SendMessages"] }, { id: w.roles.member.id, allow: ["SendMessages"] }]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toBe(`The channels here are open through <@&${w.roles.member.id}>, and a lockdown only covers @everyone, so nothing was locked.`);
  });

  it("approved on a card starts at once, also while a long job runs", async () => {
    w.home.addChannel({ name: "chat" });
    const prepared = await step(w, "security_action", w.members.mod, act("lockdown"));
    // a step that names a count reads as one that works through a list
    expect(prepared.count).toBeUndefined();
    expect(prepared.effect!.fanout).toBe(2);
    setAgentRuntime({ registry: createRegistry(CONTENT_TOOLS, { env: {} }), store: w.store });
    const plan = await w.store.plans.create({
      id: "planlock", guildId: w.guild.id, channelId: w.channels.general.id, requesterId: w.members.mod.id, turnId: "t0testturn", instruction: "lock it down",
      steps: [{ step: 1, tool: "security_action", rawInput: act("lockdown"), prepared, why: "forced" }],
      tainted: false, taintSources: [], askedAt: Date.now(), attachments: [], replyVisibility: "public", ttlMinutes: 10,
    });
    const message = await w.channels.general.send("the card");
    await w.store.plans.setCard(plan.id, w.guild.id, message.channelId, message.id);
    let free = (): void => undefined;
    const job = withGuildJob(w.guild.id, () => new Promise<void>((resolve) => (free = resolve)));
    try {
      const pressed = { user: w.members.mod.user, member: w.members.mod, guild: w.guild, guildId: w.guild.id, channel: message.channel, channelId: message.channelId, message, client: w.client, deferUpdate: async () => undefined, followUp: async () => undefined };
      const work = approvePlan(pressed as unknown as ButtonInteraction<"cached">, w.client, plan.id);
      await vi.waitFor(() => expect(isOpen(w.channels.general.id)).toBe(false));
      free();
      await work;
    } finally {
      free();
      await job;
      resetBatchStateForTests();
    }
  });

  it("ended leaves a channel that /lock closed too, and says so before and after", async () => {
    memoryTables(w);
    const [general, chat] = [w.channels.general.id, w.home.addChannel({ name: "chat" }).id];
    await perform(w, "security_action", w.members.admin, act("lockdown"));
    await rememberChannelLock(w.client, w.guild.id, chat, w.members.mod.id, null);
    const done = await perform(w, "security_action", w.members.admin, act("end_lockdown"));
    expect(done.prepared).toMatchObject({ summary: "end the lockdown: open 2 channels again", warnings: [`<#${chat}> stays closed because of /lock; unlock it on its own.`] });
    expect(done.prepared.effect!.access.join()).not.toContain(chat);
    expect(done.outcome!.summary).toBe(`opened 2 channels · 1 stays closed by /lock: <#${chat}>`);
    expect(done.outcome!.undo!.data).toMatchObject({ channelIds: expect.not.arrayContaining([chat]) });
    expect([isOpen(general), isOpen(chat)]).toEqual([true, false]);
    expect(recorded()).toEqual([]);
  });

  it("can be ended when /lock closed all of its channels, with nothing to undo", async () => {
    memoryTables(w);
    await perform(w, "security_action", w.members.admin, act("lockdown"));
    const ids = [...recorded()];
    for (const id of ids) await rememberChannelLock(w.client, w.guild.id, id, w.members.mod.id, null);
    const done = await perform(w, "security_action", w.members.admin, act("end_lockdown"));
    expect(done.prepared).toMatchObject({ risk: "confirm", summary: "end the lockdown (its channels stay closed by /lock)", effect: { access: [] } });
    expect(done.executed.ok).toBe(true);
    expect(done.outcome!.summary).toBe(`ended the lockdown · 2 stay closed by /lock: ${ids.map((id) => `<#${id}>`).join(", ")}`);
    expect(done.outcome!.undo).toBeUndefined();
    expect(ids.some(isOpen)).toBe(false);
    expect(recorded()).toEqual([]);
  });

  it("locks a hundred channels at a time and says how many stay open", async () => {
    for (let i = 0; i < 105; i++) w.home.addChannel({ name: `room-${i}` });
    const first = await perform(w, "security_action", w.members.admin, act("lockdown"));
    const line = "7 more channels stay open: one lockdown locks 100; ask again for the rest";
    expect(first.prepared).toMatchObject({ summary: "lock 100 public channels", warnings: [`${line}.`] });
    expect(first.outcome!.summary).toContain(` · ${line}`);
    const rest = await perform(w, "security_action", w.members.admin, act("lockdown"));
    expect(rest.outcome!.summary).toMatch(/^locked 7 channels;/);
    expect(rest.outcome!.summary).not.toContain("stay open:");
    expect(recorded()).toHaveLength(107);
    // the settings remember 200: the last ones that fit are locked, and then a lockdown says so instead of failing
    for (let i = 0; i < 6; i++) w.home.addChannel({ name: `later-${i}` });
    w.live().moderation.lockdownChannelIds.push(...Array.from({ length: 88 }, (_, i) => `1${String(i).padStart(17, "0")}`));
    const last = await perform(w, "security_action", w.members.admin, act("lockdown"));
    expect(last.outcome!.summary).toContain("1 more channel stays open: ZARU keeps at most 200 channels locked");
    expect(await refusal(w, "security_action", w.members.admin, act("lockdown"))).toBe("A lockdown is already on. 1 more channel stays open: ZARU keeps at most 200 channels locked.");
  });

  it("needs a channel both can manage, and safe words", async () => {
    w.home.setPerms(w.roles.mod.id, ["ManageGuild", "ManageMessages"]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toMatch(/Manage Channels/);
    w.home.setPerms(w.roles.mod.id, ["ManageGuild", "ManageChannels", "ManageRoles"]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown", { reason: "see https://dlscord-gift.com" }))).toMatch(/scam/);
    for (const id of [w.channels.general.id, w.channels.voice.id]) w.home.setOverwrites(id, [{ id: w.roles.mod.id, deny: ["ManageRoles"] }]);
    expect(await refusal(w, "security_action", w.members.mod, act("lockdown"))).toMatch(/no channel left/);
  });
});

describe("raid mode", () => {
  it("goes on at once for a mod; undoing that posts a card for an admin", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("raid_mode_on", { hours: 2 }));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true }, summary: expect.stringContaining("120 min") });
    expect(w.live().moderation).toMatchObject({ raidMode: true, raidModeUntil: expect.any(String) });
    expect(await press(w, done.row!.id, w.members.mod)).toMatchObject({ ok: false });
    const reverse = await press(w, done.row!.id, w.members.admin);
    expect(reverse).toMatchObject({ ok: true, prepared: { risk: "confirm", effect: { lowers: true } } });
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.live().moderation.raidMode).toBe(false);
  });

  it("pauses invites and lets them work again in the asker's name", async () => {
    const edits = () => w.rest.calls.filter((c) => c.method === "PATCH" && /^\/guilds\/\d+$/.test(c.route)).map((c) => ({ features: c.body.features, reason: c.reason }));
    const done = await perform(w, "security_action", w.members.mod, act("raid_mode_on", { reason: "bots joining" }));
    expect(edits()).toEqual([{ features: ["INVITES_DISABLED"], reason: expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.mod.id} · .*bots joining`)) }]);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(edits().slice(1)).toEqual([{ features: [], reason: expect.stringMatching(new RegExp(`^ZARU AI · ${w.members.admin.id} · `)) }]);
  });

  it("says so when Discord didn't pause the invites, or lets them stay off", async () => {
    w.rest.fail("PATCH", /^\/guilds\/\d+$/, 50013);
    const on = await perform(w, "security_action", w.members.mod, act("raid_mode_on"));
    expect(on.outcome!.summary).toBe("raid mode is on for 30 min: new joins are turned away, but invites could not be paused");
    w.live().moderation.raidMode = false;
    w = contentWorld();
    const fine = await perform(w, "security_action", w.members.admin, act("raid_mode_on"));
    expect(fine.outcome!.summary).toBe("raid mode is on for 30 min: new joins are turned away and invites are paused");
    w.rest.fail("PATCH", /^\/guilds\/\d+$/, 50013);
    const off = await perform(w, "security_action", w.members.admin, act("raid_mode_off"));
    expect(off.outcome!.summary).toBe("raid mode is off: joins work again, but invites are still off; switch them on again in Discord");
  });

  it("doesn't promise invites while a pause keeps them off", async () => {
    const until = new Date(Math.floor(Date.now() / 1000) * 1000 + 7_200_000);
    const stay = `joins work again; invites stay paused until <t:${until.getTime() / 1000}:f>`;
    Object.assign(w.live().moderation, { raidMode: true, raidModeUntil: null });
    w.incidents.invites_disabled_until = until.toISOString();
    const off = await perform(w, "security_action", w.members.admin, act("raid_mode_off"));
    expect([off.prepared.summary, off.outcome!.summary]).toEqual([`turn raid mode off: ${stay}`, `raid mode is off: ${stay}`]);
    // undoing raid mode reads the same
    const on = await perform(w, "security_action", w.members.admin, act("raid_mode_on"));
    const back = await takeBack(w, on.row!.id, w.members.admin);
    expect([back.prepared.summary, back.outcome!.summary]).toEqual([`turn raid mode off: ${stay}`, `raid mode is off: ${stay}`]);
  });

  it("goes off also when Discord can't say what is paused", async () => {
    Object.assign(w.live().moderation, { raidMode: true, raidModeUntil: null });
    w.rest.fail("GET", /^\/guilds\/\d+$/, 0);
    const off = await perform(w, "security_action", w.members.admin, act("raid_mode_off"));
    expect(off.executed.ok).toBe(true);
    expect(off.outcome!.summary).toBe("raid mode is off: joins and invites work again");
    expect(w.live().moderation.raidMode).toBe(false);
  });

  it("defaults to 30 minutes, and isn't undone once it was set again", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("raid_mode_on"));
    expect(done.prepared.summary).toContain("30 min");
    expect(await refusal(w, "security_action", w.members.mod, act("raid_mode_on"))).toMatch(/already on/);
    w.live().moderation.raidModeUntil = new Date(Date.now() + 9_000_000).toISOString();
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
  });

  it("goes off on an admin's card; undoing that puts it on again at once, for the time that was left", async () => {
    expect(await refusal(w, "security_action", w.members.admin, act("raid_mode_off"))).toMatch(/isn't on/);
    Object.assign(w.live().moderation, { raidMode: true, raidModeUntil: new Date(Date.now() + 40 * 60_000).toISOString() });
    expect(await refusal(w, "security_action", w.members.mod, act("raid_mode_off"))).toMatch(/admin/);
    const done = await perform(w, "security_action", w.members.admin, act("raid_mode_off"));
    expect(done.prepared.risk).toBe("confirm");
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared).toMatchObject({ risk: "low", summary: expect.stringContaining("40 min") });
    expect(w.live().moderation.raidMode).toBe(true);
  });
});

describe("Discord's incident actions", () => {
  const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
  const hoursLeft = (at: string | null) => Math.round((Date.parse(at ?? "") - Date.now()) / 3_600_000);

  it("pauses for a mod at once, keeping the other pause as it is", async () => {
    w.incidents.dms_disabled_until = inHours(5);
    const { dms_disabled_until } = w.incidents;
    const done = await perform(w, "security_action", w.members.mod, act("pause_invites", { hours: 3 }));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true } });
    expect(hoursLeft(w.incidents.invites_disabled_until)).toBe(3);
    expect(w.incidents.dms_disabled_until).toBe(dms_disabled_until);
    await perform(w, "security_action", w.members.mod, act("pause_dms", { hours: 24 }));
    expect(hoursLeft(w.incidents.dms_disabled_until)).toBe(24);
    expect(hoursLeft(w.incidents.invites_disabled_until)).toBe(3);
  });

  it("never shortens a pause that way, and stops at 24 hours", async () => {
    w.incidents.invites_disabled_until = inHours(10);
    expect(await refusal(w, "security_action", w.members.mod, act("pause_invites", { hours: 1 }))).toMatch(/already paused/);
    expect(await refusal(w, "security_action", w.members.mod, act("pause_dms", { hours: 25 }))).toMatch(/24 hours/);
  });

  it("resumes on an admin's card", async () => {
    expect(await refusal(w, "security_action", w.members.admin, act("resume_invites"))).toMatch(/aren't paused/);
    w.guildRaw.features = ["INVITES_DISABLED"];
    expect(await refusal(w, "security_action", w.members.admin, act("resume_invites"))).toMatch(/without an end time/);
    w.guildRaw.features = [];
    w.incidents.invites_disabled_until = inHours(4);
    expect(await refusal(w, "security_action", w.members.mod, act("resume_invites"))).toMatch(/admin/);
    const done = await perform(w, "security_action", w.members.admin, act("resume_invites"));
    expect(done.prepared).toMatchObject({ risk: "confirm", effect: { lowers: true } });
    expect(w.incidents.invites_disabled_until).toBeNull();
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("low");
    expect(hoursLeft(w.incidents.invites_disabled_until)).toBe(4);
  });

  it("doesn't lift a pause while raid mode keeps invites off", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("pause_invites", { hours: 2 }));
    w.live().moderation.raidMode = true;
    expect(await refusal(w, "security_action", w.members.admin, act("resume_invites"))).toMatch(/raid_mode_off ends it/);
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("raid_mode_off ends it") });
    w.incidents.invites_disabled_until = null;
    expect(await refusal(w, "security_action", w.members.admin, act("resume_invites"))).toMatch(/raid_mode_off ends it/);
    // DMs have nothing to do with it
    w.incidents.dms_disabled_until = inHours(2);
    expect((await perform(w, "security_action", w.members.admin, act("resume_dms"))).outcome!.summary).toBe("direct messages between members work again");
  });

  it("says so when invites stay off after the pause, because someone switched them off by hand", async () => {
    w.incidents.invites_disabled_until = inHours(2);
    w.guildRaw.features = ["INVITES_DISABLED"];
    const done = await perform(w, "security_action", w.members.admin, act("resume_invites"));
    expect(done.prepared.warnings).toEqual([expect.stringContaining("so they stay off")]);
    expect(w.incidents.invites_disabled_until).toBeNull();
    expect(done.outcome!.summary).toMatch(/they are still off: someone switched them off in Discord/);
    w.guildRaw.features = [];
    w.incidents.invites_disabled_until = inHours(2);
    const plain = await perform(w, "security_action", w.members.admin, act("resume_invites"));
    expect([plain.prepared.warnings ?? [], plain.outcome!.summary]).toEqual([[], "invites work again"]);
  });

  it("undoing a longer pause goes back to the shorter one, on a card", async () => {
    w.incidents.dms_disabled_until = inHours(2);
    const done = await perform(w, "security_action", w.members.mod, act("pause_dms", { hours: 12 }));
    expect(hoursLeft(w.incidents.dms_disabled_until)).toBe(12);
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("confirm");
    expect(hoursLeft(w.incidents.dms_disabled_until)).toBe(2);
  });

  it("won't undo a pause someone set to another time, or act when Discord can't be asked", async () => {
    const done = await perform(w, "security_action", w.members.mod, act("pause_invites", { hours: 2 }));
    w.incidents.invites_disabled_until = inHours(6);
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
    w.rest.fail("GET", /^\/guilds\/\d+$/, 0);
    expect(await refusal(w, "security_action", w.members.mod, act("pause_invites", { hours: 20 }))).toMatch(/couldn't check/);
  });
});

it("needs a mod with the server permission for it", async () => {
  expect(await refusal(w, "security_action", w.members.vip, act("lockdown"))).toMatch(/staff/);
  w.home.setPerms(w.roles.mod.id, ["ManageMessages"]);
  expect(await refusal(w, "security_action", w.members.mod, act("raid_mode_on"))).toMatch(/Manage Server/);
  expect(await refusal(w, "security_action", w.members.mod, act("melt_down"))).toBeTruthy();
});
