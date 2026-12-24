import { beforeEach, describe, expect, it } from "vitest";
import { AuditLogEvent } from "discord.js";
import { PERSONAL_TOOLS, PRIVATE_TEXT_TOOLS } from "@knox/config";
import type { NewActionRow } from "../../types.js";
import { quoted } from "../../sanitize.js";
import { snowflake } from "../../testing/fakes.js";
import { SAID, callAs, createReadWorld, everything, refusalAs, trustedText, untrustedText, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
  world.home.setPerms(world.roles.mod.id, ["ViewAuditLog", "BanMembers", "KickMembers"]);
});

type Row = Record<string, unknown> & { did: string; by: string; to?: string };

describe("audit_log", () => {
  const all = { action: "any", user: "", target: "", limit: 50 };
  const entry = (n: number, action: AuditLogEvent, target: string | null, extra: Record<string, unknown> = {}) => ({ id: snowflake(n, Date.now() - n * 60_000), user_id: world.members.admin.id, target_id: target, action_type: action, changes: [], ...extra });
  const entries = (...list: ReturnType<typeof entry>[]) =>
    world.rest.on("GET", /\/audit-logs$/, (call) => {
      const type = call.query?.get("action_type");
      return { audit_log_entries: list.filter((row) => !type || row.action_type === Number(type)), users: [], webhooks: [], integrations: [], guild_scheduled_events: [], threads: [], application_commands: [], auto_moderation_rules: [] };
    });

  it("gives who and what as ids, and reasons and changed values as untrusted text", async () => {
    entries(
      entry(1, AuditLogEvent.MemberBanAdd, world.members.member.id, { reason: SAID.banReason }),
      entry(2, AuditLogEvent.ChannelUpdate, world.channels.general.id, { changes: [{ key: "name", old_value: "walnut-talk", new_value: "general" }] }),
      entry(3, AuditLogEvent.RoleUpdate, world.roles.vip.id, { changes: [{ key: "permissions", old_value: "0", new_value: "8" }] }),
    );
    const outcome = await callAs(world, world.members.mod, "audit_log", all);
    const { entries: rows, lookedThrough } = outcome.data as { entries: Row[]; lookedThrough: number };
    expect(lookedThrough).toBe(3);
    expect(rows[0]).toMatchObject({ did: "member ban add", by: `<@${world.members.admin.id}>`, to: `<@${world.members.member.id}>` });
    expect(rows[1]).toMatchObject({ to: `<#${world.channels.general.id}>` });
    expect(rows[2]).toMatchObject({ to: `<@&${world.roles.vip.id}>` });
    const said = outcome.untrusted!.find((block) => block.source === "audit_reason")!.text;
    expect(said).toContain(`reason: ${SAID.banReason}`);
    expect(said).toContain("name: walnut-talk → general");
    expect(said).toContain("+ Administrator");
    expect(trustedText(outcome)).not.toMatch(/walnut/);
    expect(outcome.sourceChannelIds).toEqual([world.channels.general.id]);
    expect(outcome.sensitive).toBeUndefined();
  });

  it("filters by action, by who did it and by what it was done to", async () => {
    entries(
      entry(1, AuditLogEvent.MemberUpdate, world.members.member.id, { changes: [{ key: "communication_disabled_until", new_value: "2026-01-01" }] }),
      entry(2, AuditLogEvent.MemberUpdate, world.members.vip.id, { changes: [{ key: "nick", new_value: "x" }] }),
      entry(3, AuditLogEvent.MemberKick, world.members.vip.id, { user_id: world.members.mod2.id }),
    );
    const did = async (input: object) => ((await callAs(world, world.members.mod, "audit_log", { ...all, ...input })).data as { entries: Row[] }).entries.map((row) => row.did);
    expect(await did({ action: "timeout" })).toEqual(["timeout"]);
    expect(await did({ action: "kick" })).toEqual(["member kick"]);
    const options = { channel_id: world.channels.general.id, auto_moderation_rule_name: "r", auto_moderation_rule_trigger_type: "1" };
    entries(entry(1, AuditLogEvent.AutoModerationUserCommunicationDisabled, world.members.member.id, { options }), entry(2, AuditLogEvent.AutoModerationFlagToChannel, world.members.member.id, { options }));
    expect(await did({ action: "timeout" })).toEqual(["auto moderation user communication disabled"]);
    expect(await did({ action: "automod" })).toHaveLength(2);
    entries(entry(1, AuditLogEvent.MemberUpdate, world.members.vip.id, { changes: [{ key: "nick", new_value: "x" }] }), entry(3, AuditLogEvent.MemberKick, world.members.vip.id, { user_id: world.members.mod2.id }));
    expect(await did({ user: `<@${world.members.mod2.id}>` })).toEqual(["member kick"]);
    expect(await did({ target: `<@${world.members.vip.id}>` })).toEqual(["member update", "member kick"]);
    expect(await did({ target: "vipuser" })).toHaveLength(2);
  });

  it("leaves out channels hidden from staff below Administrator, also ones that are gone", async () => {
    const gone = "444444444444444444";
    const overwrites = [{ id: world.guild.id, type: 0, allow: "0", deny: "1024" }];
    entries(
      entry(1, AuditLogEvent.ChannelUpdate, world.places.lair.id, { changes: [{ key: "topic", new_value: "doomsday" }] }),
      entry(2, AuditLogEvent.MessageDelete, world.members.member.id, { options: { channel_id: world.places.lair.id, count: "3" } }),
      entry(3, AuditLogEvent.ChannelDelete, gone, { changes: [{ key: "name", old_value: "lost-lair" }, { key: "permission_overwrites", old_value: overwrites }] }),
      entry(4, AuditLogEvent.MemberKick, world.members.vip.id),
    );
    const mod = await callAs(world, world.members.mod, "audit_log", all);
    expect((mod.data as { entries: Row[] }).entries).toHaveLength(1);
    expect(mod.data).toMatchObject({ notShown: 3 });
    expect(everything(mod)).not.toMatch(/doomsday|lost-lair|444444444444444444/);
    expect(everything(mod)).not.toContain(world.places.lair.id);
    const owner = await callAs(world, world.members.owner, "audit_log", all);
    expect((owner.data as { entries: Row[] }).entries).toHaveLength(4);
    expect(untrustedText(owner)).toContain("lost-lair");
    expect(owner.sourceChannelIds).toEqual([world.places.lair.id]);
    // asking for the hidden channel by id answers as if it weren't there
    const missing = await refusalAs(world, world.members.mod, "audit_log", { ...all, target: "<#123456789012345678>" });
    expect(await refusalAs(world, world.members.mod, "audit_log", { ...all, target: world.places.lair.id })).toBe(missing);
  });

  it("knows a bulk delete by its channel, and a deleted message by who wrote it", async () => {
    entries(
      entry(1, AuditLogEvent.MessageBulkDelete, world.places.lair.id, { options: { count: "40" } }),
      entry(2, AuditLogEvent.MessageBulkDelete, world.channels.general.id, { options: { count: "7" } }),
      entry(3, AuditLogEvent.MessageDelete, world.members.vip.id, { options: { channel_id: world.channels.general.id, count: "2" } }),
    );
    const mod = await callAs(world, world.members.mod, "audit_log", all);
    const { entries: rows } = mod.data as { entries: Row[] };
    expect(mod.data).toMatchObject({ notShown: 1 });
    expect(rows).toMatchObject([
      { did: "message bulk delete", to: `<#${world.channels.general.id}>`, count: 7 },
      { did: "message delete", to: `<@${world.members.vip.id}>`, in: `<#${world.channels.general.id}>`, count: 2 },
    ]);
    expect(everything(mod)).not.toContain(world.places.lair.id);
    expect(untrustedText(mod)).toContain("vipuser");
    const owner = await callAs(world, world.members.owner, "audit_log", all);
    expect((owner.data as { entries: Row[] }).entries[0]).toMatchObject({ to: `<#${world.places.lair.id}>` });
    expect(owner.sourceChannelIds).toEqual(expect.arrayContaining([world.places.lair.id, world.channels.general.id]));
  });

  it("shows staff below Administrator a place only when it is proven open to them", async () => {
    const gone = (n: number) => `44444444444444444${n}`;
    const seen = [{ id: world.guild.id, type: 0, allow: "1024", deny: "0" }];
    const secret = [{ id: world.guild.id, type: 0, allow: "0", deny: "1024" }];
    const name = (value: string) => ({ key: "name", old_value: value });
    entries(
      entry(1, AuditLogEvent.ChannelUpdate, gone(1), { changes: [name("gone-and-unknown")] }),
      entry(2, AuditLogEvent.ThreadUpdate, gone(2), { changes: [name("gone-thread")] }),
      entry(3, AuditLogEvent.ChannelCreate, gone(3), { changes: [{ key: "name", new_value: "made-without-word" }] }),
      entry(4, AuditLogEvent.ChannelDelete, gone(4), { changes: [name("was-open"), { key: "permission_overwrites", old_value: seen }] }),
      entry(5, AuditLogEvent.ChannelCreate, gone(5), { changes: [{ key: "name", new_value: "was-secret" }, { key: "permission_overwrites", new_value: secret }] }),
      entry(6, AuditLogEvent.InviteDelete, null, { changes: [{ key: "code", old_value: "gonecode" }, { key: "channel_id", old_value: gone(6) }] }),
      entry(7, AuditLogEvent.ThreadDelete, gone(7), { changes: [name("dropped-thread")] }),
    );
    const mod = await callAs(world, world.members.mod, "audit_log", all);
    expect((mod.data as { entries: Row[] }).entries.map((row) => row.did)).toEqual(["channel delete"]);
    expect(mod.data).toMatchObject({ notShown: 6 });
    expect(mod.summary).toMatch(/6 more are about channels the asker can't open, or that are gone/);
    expect(everything(mod)).toContain("was-open");
    expect(everything(mod)).not.toMatch(/gone-and-unknown|gone-thread|made-without-word|was-secret|gonecode|dropped-thread/);
    // a channel or a deleted thread that isn't cached is gone: Discord isn't asked about it
    const asked = world.rest.calls.map((call) => call.route);
    for (const n of [1, 3, 4, 5, 7]) expect(asked).not.toContain(`/channels/${gone(n)}`);
    expect((((await callAs(world, world.members.owner, "audit_log", all)).data) as { entries: Row[] }).entries).toHaveLength(7);
  });

  it("asks Discord about only so many places, and leaves the rest out", async () => {
    entries(...Array.from({ length: 60 }, (_, i) => entry(i + 1, AuditLogEvent.ThreadUpdate, String(450_000_000_000_000_000n + BigInt(i)), { changes: [{ key: "name", old_value: `t${i}` }] })));
    const mod = await callAs(world, world.members.mod, "audit_log", all);
    expect(mod.data).toMatchObject({ notShown: 60, entries: [] });
    expect(world.rest.calls.filter((call) => /^\/channels\/45/.test(call.route)).length).toBeLessThanOrEqual(25);
  });

  it("counts the channels in a list, and hides a command's rule for a channel the asker can't open", async () => {
    entries(
      entry(1, AuditLogEvent.OnboardingUpdate, null, { changes: [{ key: "default_channel_ids", old_value: [world.places.lair.id], new_value: [world.places.lair.id, world.channels.general.id] }] }),
      entry(2, AuditLogEvent.ApplicationCommandPermissionUpdate, world.me.id, { options: { application_id: world.me.id }, changes: [{ key: world.places.lair.id, new_value: { id: world.places.lair.id, type: 3, permission: false } }] }),
      entry(3, AuditLogEvent.ApplicationCommandPermissionUpdate, world.me.id, { options: { application_id: world.me.id }, changes: [{ key: String(BigInt(world.guild.id) - 1n), new_value: { id: String(BigInt(world.guild.id) - 1n), type: 3, permission: true } }] }),
    );
    const mod = await callAs(world, world.members.mod, "audit_log", all);
    expect((mod.data as { entries: Row[] }).entries).toHaveLength(2);
    expect(mod.data).toMatchObject({ notShown: 1 });
    expect(untrustedText(mod)).toContain("1 channel → 2 channels");
    expect(everything(mod)).not.toContain(world.places.lair.id);
  });

  it("needs View Audit Log from both", async () => {
    world.home.setPerms(world.roles.mod.id, ["BanMembers"]);
    expect(await refusalAs(world, world.members.mod, "audit_log", all)).toMatch(/View Audit Log/);
    expect(await refusalAs(world, world.members.member, "audit_log", all)).not.toBeNull();
  });
});

describe("list_cases", () => {
  it("lists numbers, ids and dates as data, and every reason and evidence text as untrusted", async () => {
    const outcome = await callAs(world, world.members.mod, "list_cases", { member: "", type: "any", limit: 25 });
    const { cases, more } = outcome.data as { cases: Array<Record<string, unknown>>; more: boolean };
    expect(cases.map((row) => row.number)).toEqual([3, 2, 1]);
    expect(cases[1]).toMatchObject({ type: "mute", member: `<@${world.members.member.id}>`, by: `<@${world.members.mod.id}>`, minutes: 10 });
    expect(more).toBe(false);
    const said = outcome.untrusted!.find((block) => block.source === "case")!.text;
    expect(said).toContain(SAID.caseReason);
    expect(said).toContain(SAID.evidence);
    expect(trustedText(outcome)).not.toMatch(/walnut|vip secret/);
    expect(everything(outcome)).not.toContain("another server");
    expect(outcome.sensitive).toBeUndefined();
  });

  it("narrows to one member, one kind, and people who have left", async () => {
    const list = async (input: object) => ((await callAs(world, world.members.mod, "list_cases", { member: "", type: "any", limit: 25, ...input })).data as { cases: Array<{ number: number }>; more: boolean });
    expect((await list({ member: `<@${world.members.vip.id}>` })).cases.map((row) => row.number)).toEqual([3]);
    expect((await list({ type: "warn" })).cases.map((row) => row.number)).toEqual([3, 1]);
    expect(await list({ limit: 1 })).toMatchObject({ more: true, cases: [{ number: 3 }] });
    expect((await list({ member: world.discord.addUser({ username: "leaver" }) })).cases).toEqual([]);
    expect(await refusalAs(world, world.members.member, "list_cases", { member: "", type: "any", limit: 5 })).not.toBeNull();
  });
});

describe("recent_actions", () => {
  const all = { scope: "server", hours: 24, requester: "" };
  const record = (over: Partial<NewActionRow> = {}) =>
    world.store.actions.record({
      guildId: world.guild.id, channelId: world.channels.general.id, turnId: null, planId: null, step: 1, tool: "warn_member", requesterId: world.members.mod2.id, approverId: null, input: { reason: "a private thought" },
      summary: `warn <@${world.members.member.id}>, reason: a private thought`, risk: "medium", status: "done", error: null, resultSummary: null, undo: { tool: "warn_member", data: null, summary: "remove the warning", fidelity: "full" }, auditReason: "x", targetIds: [world.members.member.id], createdIds: [], ...over,
    } as NewActionRow);
  const actions = (data: unknown) => (data as { actions: Array<Record<string, unknown>> }).actions;
  let turns = 0;
  /** a turn someone asked something in; without `tainted` it is still running */
  const turnOf = async (userId: string, tainted?: boolean): Promise<string> => {
    const { turns: stored } = world.store;
    const id = `t0earlier${++turns}`;
    await stored.start({ id, guildId: world.guild.id, channelId: world.channels.general.id, userId, mode: "agent", entry: "message", parentTurnId: null, question: "do the thing" });
    if (tainted !== undefined) await stored.finish(id, world.guild.id, { status: "answered", answer: "ok", model: null, requests: 1, tools: [], webSearches: 0, costUsd: 0, tainted, sensitive: false, planId: null, ms: 1 });
    return id;
  };

  it("filters by requester, scope and age, and only in this server", async () => {
    const { mod, mod2 } = world.members;
    const theirs = await record();
    const mine = await record({ requesterId: mod.id, channelId: world.channels.staff.id });
    await record({ guildId: world.away.guild.id });
    const ids = async (input: object, opts = {}) => actions((await callAs(world, mod, "recent_actions", { ...all, ...input }, opts)).data).map((row) => row.id);
    expect(await ids({})).toEqual([mine, theirs]);
    expect(await ids({ requester: `<@${mod2.id}>` })).toEqual([theirs]);
    expect(await ids({ requester: "secondmod" })).toEqual([theirs]);
    expect(await ids({ scope: "mine" })).toEqual([mine]);
    expect(await ids({ scope: "here" })).toEqual([theirs]);
    expect(await ids({ scope: "here" }, { channel: world.channels.staff })).toEqual([mine]);
    expect(await refusalAs(world, mod, "recent_actions", { ...all, scope: "mine", requester: `<@${mod2.id}>` })).toMatch(/only what you asked for/);
  });

  it("shows what was done and whether it can be undone, without another staff member's reason or input", async () => {
    await record({ turnId: await turnOf(world.members.mod2.id, false) });
    const outcome = await callAs(world, world.members.mod, "recent_actions", all);
    expect(actions(outcome.data)[0]).toMatchObject({ did: `warn <@${world.members.member.id}>`, by: `<@${world.members.mod2.id}>`, in: `<#${world.channels.general.id}>`, undo: "possible" });
    expect(everything(outcome)).not.toContain("private thought");
    // the asker's own requests come back whole
    const own = await callAs(world, world.members.mod2, "recent_actions", { ...all, scope: "mine" });
    expect(actions(own.data)[0]!.did).toContain("private thought");
    // nothing here taints the turn, so an undo right after it needs no extra card
    expect(outcome.untrusted).toBeUndefined();
    expect(outcome.sourceChannelIds).toEqual([world.channels.general.id]);
  });

  it("keeps another person's own reminders and notes out, also from the guild owner", async () => {
    const { member, mod, owner } = world.members;
    expect([...PERSONAL_TOOLS]).toEqual(expect.arrayContaining(["my_memory", "my_reminders", ...PRIVATE_TEXT_TOOLS]));
    for (const tool of PERSONAL_TOOLS) await record({ tool, requesterId: member.id, summary: "remind them tomorrow", targetIds: [] });
    const own = await record({ tool: "my_memory", requesterId: mod.id, summary: "remember a note", targetIds: [] });
    expect((await callAs(world, owner, "recent_actions", all)).data).toMatchObject({ total: 0, actions: [] });
    expect(actions((await callAs(world, mod, "recent_actions", all)).data).map((row) => row.id)).toEqual([own]);
  });

  it("still finds an action behind hundreds of other people's own rows", async () => {
    const theirs = await record();
    for (let i = 0; i < 450; i++) await record({ tool: "my_reminders", requesterId: world.members.member.id, summary: "a reminder", targetIds: [] });
    const outcome = await callAs(world, world.members.mod, "recent_actions", all);
    expect(actions(outcome.data).map((row) => row.id)).toEqual([theirs]);
    expect(outcome.data).toMatchObject({ total: 1 });
    expect(outcome.summary).not.toMatch(/may be more/);
  });

  it("says that there may be more when it stopped looking", async () => {
    for (let i = 0; i < 100; i++) await record();
    expect((await callAs(world, world.members.mod, "recent_actions", all)).summary).toMatch(/There may be more/);
  });

  it("leaves the words another staff member typed out, but says what was done and made", async () => {
    const { general } = world.channels;
    const made = world.home.addChannel({ name: "fresh" });
    const turnId = await turnOf(world.members.mod2.id, false);
    await record({ tool: "set_nickname", summary: `set the nickname of <@${world.members.vip.id}> to "sir "quote" lord" (reason: he "asked")` });
    await record({ tool: "create_channel", summary: 'create the text channel "fresh" with the topic "read "this" or else" in the category "Main"', createdIds: [made.id] });
    await record({ tool: "set_topic", summary: `set the topic of <#${general.id}> to "unfinished busi…`, targetIds: [general.id] });
    await record({ tool: "rename_channel", summary: `rename <#${general.id}> to "loud place" and lock it`, targetIds: [general.id], turnId });
    const outcome = await callAs(world, world.members.mod, "recent_actions", all);
    expect(actions(outcome.data).map((row) => row.did)).toEqual([
      `rename <#${general.id}> to "..." and lock it`,
      `set the topic of <#${general.id}> to "..."`,
      'create the text channel "..."',
      `set the nickname of <@${world.members.vip.id}> to "..."`,
    ]);
    expect(actions(outcome.data)[2]).toMatchObject({ made: [`<#${made.id}>`] });
    expect(everything(outcome)).not.toMatch(/sir|lord|asked"|this|or else|unfinished|loud/);
    expect(outcome.sourceChannelIds).toContain(made.id);
    // whoever asked for it sees it whole
    expect(everything(await callAs(world, world.members.mod2, "recent_actions", all))).toContain("loud place");
  });

  it("leaves the typed words out of the summaries the tools write, and keeps the rest", async () => {
    const { general } = world.channels;
    await record({ tool: "purge", summary: `delete 3 messages containing ${quoted('the "walnut" plan')} in <#${general.id}>, keeping the newest 2` });
    await record({ tool: "server_tag", summary: `save the tag ${quoted("walnut plan", 40)}` });
    await record({ tool: "post_message", summary: `post a message in ${quoted("#walnut-plan", 60)} (made by an earlier step) with an image` });
    await record({ tool: "emoji", summary: "delete the emoji <:walnutplan:900000000000000001>" });
    await record({ tool: "emoji", summary: "add the emoji :walnutplan:" });
    const outcome = await callAs(world, world.members.mod, "recent_actions", all);
    expect(actions(outcome.data).map((row) => row.did)).toEqual([
      "add an emoji",
      "delete emoji 900000000000000001",
      'post a message in "..." (made by an earlier step) with an image',
      "save a tag",
      `delete 3 messages containing "..." in <#${general.id}>, keeping the newest 2`,
    ]);
    expect(everything(outcome)).not.toContain("walnut");
  });

  it("shows the asker their own words only from a turn that read nobody else's", async () => {
    const { mod } = world.members;
    const { general } = world.channels;
    const rename = (turnId: string | null, over: Partial<NewActionRow> = {}) => record({ tool: "rename_channel", requesterId: mod.id, turnId, summary: `rename <#${general.id}> to "loud place"`, targetIds: [general.id], ...over });
    await rename(await turnOf(mod.id, false));
    await rename("t0testturn");
    await rename(await turnOf(mod.id, true));
    await rename(await turnOf(mod.id));
    await rename("t0nobodyknows");
    await rename(null, { status: "failed", undo: null, error: 'There is already a channel called "loud place".' });
    const rows = actions((await callAs(world, mod, "recent_actions", all, { turnId: "t0testturn" })).data);
    const [whole, without] = [`rename <#${general.id}> to "loud place"`, `rename <#${general.id}> to "..."`];
    expect(rows.map((row) => row.did)).toEqual([without, without, without, without, whole, whole]);
    expect(rows[0]!.error).toBe('There is already a channel called "...".');
  });

  it("says what a step did before it stopped, and that its Undo is still there", async () => {
    const { store, guild, members } = world;
    const undo = { tool: "mass_role", data: null, summary: "take it back", fidelity: "partial" as const };
    const half = await record({ tool: "mass_role", summary: "give a role to 3 members", status: "running", undo: null });
    await store.actions.progress(half, guild.id, [members.member.id, members.vip.id]);
    await store.actions.finish(half, guild.id, { status: "failed", error: "Discord stopped answering", resultSummary: null, undo, createdIds: [], snapshot: null });
    const never = await record({ status: "failed", undo: null });
    const rows = async () => actions((await callAs(world, members.mod, "recent_actions", all)).data);
    const [second, first] = await rows();
    expect(first).toMatchObject({ id: half, status: "failed", doneBeforeItStopped: 2, undo: "possible" });
    expect(second).toMatchObject({ id: never, status: "failed" });
    for (const key of ["undo", "doneBeforeItStopped", "lastUndoTry"]) expect(second).not.toHaveProperty(key);
    expect(first).not.toHaveProperty("lastUndoTry");

    // an Undo that didn't work can be tried again
    await store.actions.claimUndo(guild.id, half, members.mod2.id);
    expect((await rows())[1]).toMatchObject({ undo: "being undone" });
    await store.actions.finishUndo(guild.id, half, false, "Changed since");
    expect((await rows())[1]).toMatchObject({ undo: "possible", undoUntil: expect.any(String), lastUndoTry: "failed" });
    await store.actions.claimUndo(guild.id, half, members.mod2.id);
    await store.actions.finishUndo(guild.id, half, true, "undone");
    expect((await rows())[1]).toMatchObject({ undo: "already undone" });
    expect((await rows())[1]).not.toHaveProperty("lastUndoTry");
  });

  it("leaves out another person's action on a place that is gone", async () => {
    await record({ tool: "archive_thread", summary: "archive <#433333333333333333>", targetIds: ["433333333333333333"] });
    const outcome = await callAs(world, world.members.mod, "recent_actions", all);
    expect(outcome.data).toMatchObject({ total: 0, notShown: 1 });
    expect(everything(outcome)).not.toContain("433333333333333333");
    expect((await callAs(world, world.members.mod2, "recent_actions", all)).data).toMatchObject({ total: 1 });
  });

  it("leaves out actions on channels the asker can't open", async () => {
    await record({ tool: "set_topic", summary: `set the topic of <#${world.places.lair.id}>`, targetIds: [world.places.lair.id] });
    const mod = await callAs(world, world.members.mod, "recent_actions", all);
    expect(mod.data).toMatchObject({ total: 0, notShown: 1, actions: [] });
    expect(everything(mod)).not.toContain(world.places.lair.id);
    expect((await callAs(world, world.members.owner, "recent_actions", all)).sourceChannelIds).toContain(world.places.lair.id);
  });

  it("leaves out a step over many places when one it already did is hidden from the asker", async () => {
    const { store, guild, channels, places, members } = world;
    const many = await record({ tool: "lockdown", summary: "lock 2 channels", status: "running", undo: null, targetIds: [channels.general.id] });
    await store.actions.progress(many, guild.id, [channels.general.id, places.lair.id]);
    await store.actions.finish(many, guild.id, { status: "done", error: null, resultSummary: null, undo: null, createdIds: [], snapshot: null });
    expect((await callAs(world, members.mod, "recent_actions", all)).data).toMatchObject({ total: 0, notShown: 1 });
    expect((await callAs(world, members.owner, "recent_actions", all)).data).toMatchObject({ total: 1 });
  });

  it("says every kind of row the same way as before it shared its words with the dashboard", async () => {
    const { store, guild, channels, places, members, roles } = world;
    const { mod, mod2, member, owner } = members;
    const clean = await turnOf(mod.id, false);
    const undo = { tool: "x", data: null, summary: "back", fidelity: "full" as const };
    const made = world.home.addChannel({ name: "fresh" });
    const finish = (id: number, over: object = {}) => store.actions.finish(id, guild.id, { status: "done", error: null, resultSummary: null, undo, createdIds: [], snapshot: null, ...over });
    await record({ requesterId: mod.id, turnId: clean, approverId: mod.id, summary: `rename <#${channels.general.id}> to "loud place"`, targetIds: [channels.general.id] });
    await record({ summary: `rename <#${channels.general.id}> to "loud place", reason: a private thought`, targetIds: [channels.general.id], undo: null });
    await record({ tool: "create_role", summary: 'create the role "Hosts"', createdIds: [roles.vip.id, made.id, "433333333333333333"] });
    await record({ requesterId: mod.id, turnId: clean, status: "refused", undo: null, error: 'There is already a channel called "loud place".' });
    await record({ status: "refused", undo: null, error: "nobody else hears this" });
    const half = await record({ tool: "mass_role", summary: "give a role to 3 members", status: "running", undo: null });
    await store.actions.progress(half, guild.id, [member.id]);
    await finish(half, { status: "failed", error: "Discord stopped answering" });
    const tried = await record({ status: "running" });
    await finish(tried);
    await store.actions.claimUndo(guild.id, tried, mod2.id);
    await store.actions.finishUndo(guild.id, tried, false, "changed since");
    const undone = await record({ status: "running" });
    await finish(undone);
    await store.actions.claimUndo(guild.id, undone, mod2.id);
    await store.actions.finishUndo(guild.id, undone, true, "put back");
    await record({ status: "undo", undoesActionId: undone, undo: null, summary: "remove the warning" });
    await record({ channelId: places.lair.id });
    await record({ summary: `lock <#${places.lair.id}>`, targetIds: [places.lair.id] });
    await record({ requesterId: mod.id, turnId: clean, summary: "archive <#433333333333333333>", targetIds: [] });
    await record({ tool: "my_reminders", requesterId: member.id, summary: "a reminder" });

    const names = new Map([[mod.id, "mod"], [mod2.id, "mod2"], [member.id, "member"], [owner.id, "owner"], [channels.general.id, "general"], [places.lair.id, "lair"], [made.id, "fresh"], [roles.vip.id, "vip"]]);
    const shown = async (who: typeof mod) => {
      const { data, summary, sourceChannelIds } = await callAs(world, who, "recent_actions", all);
      const plain = JSON.stringify([summary, ...actions(data).map((row) => JSON.stringify(row)), JSON.stringify(sourceChannelIds)]).replace(/<t:\d+:f> = [\dTZ:-]+/g, "TIME").replace(/\d{17,20}/g, (id) => names.get(id) ?? id);
      return JSON.parse(plain) as string[];
    };
    expect(await shown(mod)).toMatchInlineSnapshot(`
      [
        "11 actions by ZARU's AI in the last 24 hours, newest first. 1 more are about channels the asker can't open, or that are gone so I can't tell.",
        "{"id":12,"at":"TIME","tool":"warn_member","did":"archive <#433333333333333333>","status":"done","by":"<@mod>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "{"id":10,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"done","by":"<@mod2>","undo":"possible","undoUntil":"TIME"}",
        "{"id":9,"at":"TIME","tool":"warn_member","did":"remove the warning","status":"an undo","by":"<@mod2>","in":"<#general>","undoes":8}",
        "{"id":8,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"done","by":"<@mod2>","in":"<#general>","undo":"already undone"}",
        "{"id":7,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"done","by":"<@mod2>","in":"<#general>","undo":"possible","undoUntil":"TIME","lastUndoTry":"failed"}",
        "{"id":6,"at":"TIME","tool":"mass_role","did":"give a role to 3 members","status":"failed","by":"<@mod2>","in":"<#general>","doneBeforeItStopped":1,"undo":"possible","undoUntil":"TIME"}",
        "{"id":5,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"refused","by":"<@mod2>","in":"<#general>"}",
        "{"id":4,"at":"TIME","tool":"warn_member","did":"warn <@member>, reason: a private thought","status":"refused","by":"<@mod>","in":"<#general>","error":"There is already a channel called \\"loud place\\"."}",
        "{"id":3,"at":"TIME","tool":"create_role","did":"create the role \\"...\\"","made":["<@&vip>","<#fresh>"],"status":"done","by":"<@mod2>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "{"id":2,"at":"TIME","tool":"warn_member","did":"rename <#general> to \\"...\\"","status":"done","by":"<@mod2>","in":"<#general>","undo":"not possible"}",
        "{"id":1,"at":"TIME","tool":"warn_member","did":"rename <#general> to \\"loud place\\"","status":"done","by":"<@mod>","approvedBy":"<@mod>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "["general","fresh"]",
      ]
    `);
    expect(await shown(owner)).toMatchInlineSnapshot(`
      [
        "12 actions by ZARU's AI in the last 24 hours, newest first.",
        "{"id":12,"at":"TIME","tool":"warn_member","did":"archive <#433333333333333333>","status":"done","by":"<@mod>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "{"id":11,"at":"TIME","tool":"warn_member","did":"lock <#lair>","status":"done","by":"<@mod2>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "{"id":10,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"done","by":"<@mod2>","in":"<#lair>","undo":"possible","undoUntil":"TIME"}",
        "{"id":9,"at":"TIME","tool":"warn_member","did":"remove the warning","status":"an undo","by":"<@mod2>","in":"<#general>","undoes":8}",
        "{"id":8,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"done","by":"<@mod2>","in":"<#general>","undo":"already undone"}",
        "{"id":7,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"done","by":"<@mod2>","in":"<#general>","undo":"possible","undoUntil":"TIME","lastUndoTry":"failed"}",
        "{"id":6,"at":"TIME","tool":"mass_role","did":"give a role to 3 members","status":"failed","by":"<@mod2>","in":"<#general>","doneBeforeItStopped":1,"undo":"possible","undoUntil":"TIME"}",
        "{"id":5,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"refused","by":"<@mod2>","in":"<#general>"}",
        "{"id":4,"at":"TIME","tool":"warn_member","did":"warn <@member>","status":"refused","by":"<@mod>","in":"<#general>"}",
        "{"id":3,"at":"TIME","tool":"create_role","did":"create the role \\"...\\"","made":["<@&vip>","<#fresh>"],"status":"done","by":"<@mod2>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "{"id":2,"at":"TIME","tool":"warn_member","did":"rename <#general> to \\"...\\"","status":"done","by":"<@mod2>","in":"<#general>","undo":"not possible"}",
        "{"id":1,"at":"TIME","tool":"warn_member","did":"rename <#general> to \\"...\\"","status":"done","by":"<@mod>","approvedBy":"<@mod>","in":"<#general>","undo":"possible","undoUntil":"TIME"}",
        "["general","lair","fresh"]",
      ]
    `);
  });
});
