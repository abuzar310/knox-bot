import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS, TOGGLES, toggleState } from "../../../assistant/settings-map.js";
import { setQuarantineRole } from "../../../role-guard.js";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { contentWorld, perform, press, refusal, say, step, takeBack, type ContentWorld } from "./testing/harness.js";
import { ALARM_SWITCHES, CHANNEL_SETTINGS, LOG_SETTINGS, ROLE_SETTINGS, SWITCHES } from "./zaru.js";

vi.mock("../../../../config/save-settings.js", async (original) => ({ ...(await original<object>()), persistGuildSettings: (await import("./testing/settings.js")).saveInPlace }));
vi.mock("../../../safe-url.js", async (original) => {
  const real = await original<{ isSafePublicUrl(url: string): Promise<boolean> }>();
  return { ...real, isSafePublicUrl: async (url: string) => /^https?:\/\/cdn\.example\.com\//.test(url) || real.isSafePublicUrl(url) };
});

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
});
afterEach(clearAgentRuntimeForTests);

const set = (name: string, value: string) => ({ name, value });

it("covers every setting the assistant knows", () => {
  expect([...CHANNEL_SETTINGS, ...ROLE_SETTINGS].sort()).toEqual(Object.keys(SETTINGS).sort());
  expect([...SWITCHES].sort()).toEqual(Object.keys(TOGGLES).filter((k) => !k.startsWith("module_")).sort());
  for (const name of LOG_SETTINGS) expect(CHANNEL_SETTINGS).toContain(name);
  for (const name of ALARM_SWITCHES) expect(SWITCHES).toContain(name);
});

describe("zaru_channel_setting", () => {
  it("sets a log channel that was off at once, turning its switch on, and the Undo is an alarm", async () => {
    w.live().features.logMessages = false;
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("log_message_channel", "staff"));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { raises: true, alarm: false }, warnings: [] });
    expect(w.live().features).toMatchObject({ logMessageChannelId: w.channels.staff.id, logMessages: true });
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared).toMatchObject({ risk: "confirm", effect: { alarm: true }, summary: "turn ZARU's message log channel off and switch message logs off again" });
    expect(w.live().features).toMatchObject({ logMessageChannelId: null, logMessages: false });
  });

  it("makes the Undo an alarm too when it only switches a log off again", async () => {
    for (const [name, key, toggle] of [["log_message_channel", "logMessageChannelId", "logMessages"], ["log_join_channel", "logJoinChannelId", "logMembers"], ["log_server_channel", "logServerChannelId", "logServer"], ["log_voice_channel", "logVoiceChannelId", "logVoice"]] as const) {
      Object.assign(w.live().features, { [key]: w.channels.staff.id, [toggle]: false });
      const done = await perform(w, "zaru_channel_setting", w.members.admin, set(name, "staff"));
      expect(done.prepared, name).toMatchObject({ risk: "low", effect: { raises: true, alarm: false } });
      expect(w.live().features[toggle]).toBe(true);
      const back = await takeBack(w, done.row!.id, w.members.admin);
      expect(back.prepared, name).toMatchObject({ risk: "confirm", effect: { lowers: true, alarm: true }, summary: expect.stringMatching(/ and switch .* logs off again$/) });
      expect(w.live().features).toMatchObject({ [key]: w.channels.staff.id, [toggle]: false });
    }
  });

  it("counts a log that uses the shared log channel as one that is on", async () => {
    const settings = w.live();
    settings.logChannelId = w.channels.log.id;
    Object.assign(settings.features, { logMessages: true, logMembers: true, logServer: true, logVoice: true });
    const shared = ["log_message_channel", "log_member_channel", "log_join_channel", "log_server_channel", "log_voice_channel", "ticket_log_channel"];
    for (const name of shared) {
      expect(await step(w, "zaru_channel_setting", w.members.admin, set(name, "staff")), name).toMatchObject({ risk: "confirm", effect: { lowers: true, alarm: true }, summary: expect.stringContaining(`(now <#${w.channels.log.id}>)`) });
      expect(await say(w, "zaru_channel_setting", w.members.admin, set(name, "staff"), { tainted: true }), name).toMatchObject({ ok: false });
      // naming the channel it already uses moves nothing
      expect((await step(w, "zaru_channel_setting", w.members.admin, set(name, w.channels.log.id))).risk, name).toBe("low");
    }
    // modmail has no such fallback
    expect((await step(w, "zaru_channel_setting", w.members.admin, set("modmail_channel", "staff"))).risk).toBe("low");
    // switched off, or with no log channel behind it, there is nothing to move
    Object.assign(settings.features, { logMessages: false, logMembers: false, logServer: false, logVoice: false });
    for (const name of shared.slice(0, 5)) expect((await step(w, "zaru_channel_setting", w.members.admin, set(name, "staff"))).risk, name).toBe("low");
    settings.logChannelId = null;
    Object.assign(settings.features, { logMessages: true, logMembers: true, logServer: true, logVoice: true });
    for (const name of shared) expect(await step(w, "zaru_channel_setting", w.members.admin, set(name, "staff")), name).toMatchObject({ risk: "low", effect: { raises: true, alarm: false }, summary: expect.not.stringContaining("(now") });
  });

  it("puts back exactly what the setting held, not the shared log channel", async () => {
    w.live().logChannelId = w.channels.log.id;
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("log_message_channel", "staff"));
    expect(done.row!.undo!.data).toMatchObject({ before: null, after: w.channels.staff.id, toggled: false });
    expect((await takeBack(w, done.row!.id, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { alarm: true } });
    expect(w.live().features).toMatchObject({ logMessageChannelId: null, logMessages: true });
    // and an undone "off" moves the log out of the shared channel again
    w.live().features.logMessageChannelId = w.channels.staff.id;
    const off = await perform(w, "zaru_channel_setting", w.members.admin, set("log_message_channel", "off"));
    expect((await takeBack(w, off.row!.id, w.members.admin)).prepared).toMatchObject({ risk: "confirm", effect: { alarm: true } });
    expect(w.live().features.logMessageChannelId).toBe(w.channels.staff.id);
  });

  it("moves or clears a log, ticket-log or modmail channel only on an alarm card", async () => {
    const other = w.home.addChannel({ name: "other-staff", overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    for (const name of LOG_SETTINGS) {
      const { section, key } = SETTINGS[name]!;
      const bag = (section === "top" ? w.live() : w.live()[section as "features"]) as unknown as Record<string, unknown>;
      bag[key] = w.channels.staff.id;
      for (const value of [other.id, "off"]) expect(await step(w, "zaru_channel_setting", w.members.admin, set(name, value))).toMatchObject({ risk: "confirm", effect: { lowers: true, alarm: true } });
      // not right after ZARU read what other people wrote
      expect(await say(w, "zaru_channel_setting", w.members.admin, set(name, "off"), { tainted: true })).toMatchObject({ ok: false });
    }
  });

  it("warns before logs, modmail or ticket logs go where members read them", async () => {
    w.live().logChannelId = null;
    for (const [name, words] of [["log_member_channel", "staff logs"], ["modmail_channel", "private modmail"], ["ticket_log_channel", "ticket transcripts"]] as const) {
      expect(await step(w, "zaru_channel_setting", w.members.admin, set(name, "general"))).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining(words)] });
      expect(await step(w, "zaru_channel_setting", w.members.admin, set(name, "staff"))).toMatchObject({ risk: "low", warnings: [] });
    }
  });

  it("asks before the AI answers everyone in a channel", async () => {
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("ai_chat_channel", "general"));
    expect(done.prepared).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("everyone who writes")], effect: { alarm: false } });
    expect((await step(w, "zaru_channel_setting", w.members.admin, set("ai_chat_channel", "off"))).risk).toBe("low");
  });

  it("asks before counting starts in a channel, and the count goes on", async () => {
    const features = () => w.live().features;
    Object.assign(features(), { countingChannelId: w.channels.staff.id, countingCurrent: 57 });
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("counting_channel", "general"));
    expect(done.prepared).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("deletes every message")] });
    expect(features()).toMatchObject({ countingChannelId: w.channels.general.id, countingCurrent: 57 });
    await takeBack(w, done.row!.id, w.members.admin);
    expect(features()).toMatchObject({ countingChannelId: w.channels.staff.id, countingCurrent: 57 });
  });

  it("never counts in a channel ZARU logs to", async () => {
    w.live().logChannelId = w.channels.log.id;
    expect(await refusal(w, "zaru_channel_setting", w.members.owner, set("counting_channel", w.channels.log.id))).toMatch(/ZARU logs to/);
  });

  it("shows the member count only on a voice channel, and says its name is lost", async () => {
    expect(await refusal(w, "zaru_channel_setting", w.members.admin, set("stats_channel", "general"))).toMatch(/can't find/);
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("stats_channel", "Lounge"));
    expect(done.prepared).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("renames that channel")] });
    expect(done.row!.undo!.fidelity).toBe("partial");
  });

  it("leaves a log where it is when it moved after the card was made", async () => {
    w.live().logChannelId = w.channels.log.id;
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("log_channel", "staff"), {}, () => (w.live().logChannelId = w.channels.vault.id));
    expect(done.executed.ok).toBe(false);
    expect(w.live().logChannelId).toBe(w.channels.vault.id);
  });

  it("sets any other feature at once and puts it back, switch included", async () => {
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("welcome_channel", "here"));
    expect(done.prepared).toMatchObject({ risk: "low", effect: { alarm: false } });
    expect(w.live().community).toMatchObject({ welcomeChannelId: w.channels.general.id, welcomeEnabled: true });
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.live().community).toMatchObject({ welcomeChannelId: null, welcomeEnabled: false });
  });

  describe("where its feature pings a role", () => {
    let desk: string;
    const PINGED = [["modmail_channel", "modmailChannelId", "modmailPingRoleId"], ["event_reminder_channel", "eventReminderChannelId", "eventReminderRoleId"]] as const;
    beforeEach(() => {
      // this admin may ping any role in #general, and only there
      w.home.setPerms(w.roles.admin.id, ["ViewChannel", "ManageGuild", "ManageRoles"]);
      w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.admin.id, allow: ["MentionEveryone"] }]);
      desk = w.home.addChannel({ name: "desk" }).id;
    });

    it("moves only to a channel where the asker could ping that role", async () => {
      for (const [name, , role] of PINGED) {
        expect((await say(w, "zaru_channel_setting", w.members.admin, set(name, "desk"))).ok, name).toBe(true);
        w.live().features[role] = w.roles.vip.id;
        expect(await refusal(w, "zaru_channel_setting", w.members.admin, set(name, "desk")), name).toMatch(new RegExp(`ping <@&${w.roles.vip.id}> in <#${desk}>.*off first`));
        expect((await say(w, "zaru_channel_setting", w.members.admin, set(name, "general"))).ok, name).toBe(true);
        expect((await say(w, "zaru_channel_setting", w.members.owner, set(name, "desk"))).ok, name).toBe(true);
        // one anybody may ping, one that is gone, or no channel at all pings nobody they couldn't
        w.live().features[role] = w.home.addRole({ name: `Open ${name}`, position: 1, mentionable: true }).id;
        expect((await say(w, "zaru_channel_setting", w.members.admin, set(name, "desk"))).ok, name).toBe(true);
        w.live().features[role] = "123456789012345678";
        expect((await say(w, "zaru_channel_setting", w.members.admin, set(name, "desk"))).ok, name).toBe(true);
      }
      // every other feature moves as before
      expect((await say(w, "zaru_channel_setting", w.members.admin, set("counting_channel", "desk"))).ok).toBe(true);
    });

    it("goes back to its channel with the role it pinged there, and with another only when the presser could ping that", async () => {
      for (const [name, key, role] of PINGED) {
        Object.assign(w.live().features, { [key]: desk, [role]: w.roles.vip.id });
        const done = await perform(w, "zaru_channel_setting", w.members.admin, set(name, "off"));
        expect(done.executed.ok, name).toBe(true);
        w.live().features[role] = w.roles.member.id;
        expect(await press(w, done.row!.id, w.members.admin), name).toMatchObject({ ok: false, error: expect.stringContaining(`<@&${w.roles.member.id}>`) });
        expect(await press(w, done.row!.id, w.members.owner), name).toMatchObject({ ok: true });
        w.live().features[role] = w.roles.vip.id;
        await takeBack(w, done.row!.id, w.members.admin);
        expect(w.live().features[key], name).toBe(desk);
      }
    });
  });

  it("says where the count goes on when the counting channel moves", async () => {
    const first = await perform(w, "zaru_channel_setting", w.members.admin, set("counting_channel", "general"));
    expect([first.prepared.summary, first.outcome!.summary].join()).not.toContain("count goes on");
    w.live().features.countingCurrent = 57;
    const moved = await perform(w, "zaru_channel_setting", w.members.admin, set("counting_channel", "staff"));
    const words = "; the count goes on at 58 (/counting starts again at 1)";
    expect(moved.prepared.summary.endsWith(words)).toBe(true);
    expect(moved.outcome!.summary).toBe(`ZARU's counting channel is now <#${w.channels.staff.id}>${words}`);
    expect(w.live().features.countingCurrent).toBe(57);
    // no other channel, and not when it is switched off
    for (const call of [set("welcome_channel", "general"), set("counting_channel", "off")]) expect((await step(w, "zaru_channel_setting", w.members.admin, call)).summary).not.toContain("count goes on");
  });

  it("says when the module that uses the channel is off, without asking for a card", async () => {
    const off = (module: string) => `The ${module} module is off here, so this does nothing until it is switched on.`;
    Object.assign(w.live().moduleFlags, { community: false, music: false, levels: false });
    // what ZARU uses whatever is switched on, and what belongs to another module; the rest is the community module's
    const owner: Record<string, string | null> = { music_channel: "music", always_voice_channel: "music", level_up_channel: "levels", log_channel: null, rules_channel: null, announcements_channel: null, stats_channel: null, birthday_channel: null, free_games_channel: null };
    w.live().logChannelId = null;
    for (const name of CHANNEL_SETTINGS) {
      const { kind } = SETTINGS[name]!;
      const value = kind === "voice" || kind === "any" ? "Lounge" : kind === "category" ? w.channels.category.id : "staff";
      const module = name in owner ? owner[name] : "community";
      const ready = await step(w, "zaru_channel_setting", w.members.admin, set(name, value));
      expect((ready.warnings ?? []).filter((line) => line.includes("module is off")), name).toEqual(module ? [off(module)] : []);
      // these ask for a reason of their own
      expect(ready.risk, name).toBe(["ai_chat_channel", "counting_channel", "stats_channel"].includes(name) ? "confirm" : "low");
    }
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("welcome_channel", "general"));
    expect(done.outcome!.summary).toBe(`ZARU's welcome channel is now <#${w.channels.general.id}>. ${off("community")}`);
    // switching it off again needs no such note
    const gone = await perform(w, "zaru_channel_setting", w.members.admin, set("welcome_channel", "off"));
    expect([gone.prepared.warnings, gone.outcome!.summary]).toEqual([[], "ZARU's welcome channel is off"]);
    w.live().moduleFlags.community = true;
    expect((await step(w, "zaru_channel_setting", w.members.admin, set("welcome_channel", "general"))).warnings).toEqual([]);
  });

  it("keeps a change someone made since", async () => {
    const done = await perform(w, "zaru_channel_setting", w.members.admin, set("counting_channel", "general"));
    w.live().features.countingChannelId = w.channels.staff.id;
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("Changed since") });
  });

  it("wants the right kind of channel, one the asker sees and ZARU can use", async () => {
    expect(await refusal(w, "zaru_channel_setting", w.members.admin, set("voice_hub_channel", "general"))).toMatch(/can't find|voice/);
    expect((await step(w, "zaru_channel_setting", w.members.admin, set("voice_hub_channel", "Lounge"))).risk).toBe("low");
    expect((await step(w, "zaru_channel_setting", w.members.admin, set("ticket_category", w.channels.category.id))).risk).toBe("low");
    expect(await refusal(w, "zaru_channel_setting", w.members.admin, set("counting_channel", w.foreign.channel.id))).toMatch(/can't find/);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.zaru.id, deny: ["SendMessages"] }]);
    expect(await refusal(w, "zaru_channel_setting", w.members.admin, set("counting_channel", "general"))).toMatch(/ZARU.*Send Messages/);
    expect(await refusal(w, "zaru_channel_setting", w.members.admin, set("starboard_channel", "off"))).toMatch(/already off/);
  });
});

describe("zaru_role_setting", () => {
  it("refuses a powerful or a rank-mapped role that ZARU would hand out by itself", async () => {
    const plain = w.home.addRole({ name: "Newcomer", position: 1 });
    const helper = w.home.addRole({ name: "Helper", position: 1 });
    const special = w.home.addRole({ name: "Special", position: 1 });
    w.home.mapRank(helper.id, "mod");
    w.live().features.protectedRoleIds = [special.id];
    for (const name of ["auto_role", "verify_role"]) {
      // the server owner included: nobody gives every new member a staff role
      for (const member of [w.members.admin, w.members.owner]) {
        for (const role of [w.roles.mod, w.roles.admin, helper, special]) expect(await say(w, "zaru_role_setting", member, set(name, role.id)), role.name).toMatchObject({ ok: false });
        for (const role of [helper, special]) expect(await refusal(w, "zaru_role_setting", member, set(name, role.id)), role.name).toContain("so ZARU won't hand it out automatically");
      }
      expect((await step(w, "zaru_role_setting", w.members.admin, set(name, plain.id))).risk).toBe("low");
    }
  });

  it("asks first, with the channels, when the role opens some that @everyone can't see", async () => {
    const pass = w.home.addRole({ name: "Pass", position: 1 });
    w.home.setOverwrites(w.channels.staff.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: pass.id, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    for (const [name, who] of [["auto_role", "Everyone who joins"], ["verify_role", "Everyone who presses Verify"]] as const) {
      expect(await step(w, "zaru_role_setting", w.members.admin, set(name, pass.id)), name).toMatchObject({ risk: "confirm", warnings: [`${who} will see <#${w.channels.staff.id}>, which @everyone can't.`] });
    }
    // another channel opened to it after the card was made
    const done = await perform(w, "zaru_role_setting", w.members.admin, set("auto_role", pass.id), {}, () => w.home.setOverwrites(w.channels.vault.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: pass.id, allow: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]));
    expect(done.executed.ok).toBe(false);
    expect(w.live().community.autoRoleId).toBeNull();
  });

  it("refuses the quarantine role", async () => {
    const cage = w.home.addRole({ name: "Quarantined", position: 1 });
    setQuarantineRole(w.guild.id, cage.id);
    for (const name of ["auto_role", "verify_role"]) expect(await refusal(w, "zaru_role_setting", w.members.owner, set(name, cage.id)), name).toMatch(/quarantine role/);
    setQuarantineRole(w.guild.id, null);
  });

  it("refuses a ping role the asker can't ping", async () => {
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "ManageRoles"]);
    const open = w.home.addRole({ name: "Events", position: 1, mentionable: true });
    for (const name of ["modmail_ping_role", "event_reminder_role", "bump_reminder_role"]) {
      expect(await refusal(w, "zaru_role_setting", w.members.admin, set(name, w.roles.vip.id))).toMatch(/can't ping/);
      expect((await step(w, "zaru_role_setting", w.members.admin, set(name, open.id))).risk).toBe("low");
    }
  });

  it("counts a permission in one channel only for a role pinged in that channel", async () => {
    w.home.setPerms(w.roles.admin.id, ["ViewChannel", "ManageGuild", "ManageRoles"]);
    w.home.setOverwrites(w.channels.general.id, [{ id: w.roles.admin.id, allow: ["MentionEveryone"] }]);
    const vip = w.roles.vip.id;
    // asked in #general, where they may: bump reminders go anywhere, and the other two have no channel yet
    for (const name of ["bump_reminder_role", "modmail_ping_role", "event_reminder_role"]) expect(await refusal(w, "zaru_role_setting", w.members.admin, set(name, vip)), name).toMatch(/can't ping .* in every channel/);
    for (const [name, key] of [["modmail_ping_role", "modmailChannelId"], ["event_reminder_role", "eventReminderChannelId"]] as const) {
      w.live().features[key] = w.channels.general.id;
      expect((await step(w, "zaru_role_setting", w.members.admin, set(name, vip))).risk, name).toBe("low");
      w.live().features[key] = w.channels.staff.id;
      expect(await refusal(w, "zaru_role_setting", w.members.admin, set(name, vip)), name).toContain(`in <#${w.channels.staff.id}>`);
    }
    // with Mention Everyone on the whole server, anywhere
    w.home.setPerms(w.roles.admin.id, ["ViewChannel", "ManageGuild", "ManageRoles", "MentionEveryone"]);
    expect((await step(w, "zaru_role_setting", w.members.admin, set("bump_reminder_role", vip))).risk).toBe("low");
  });

  it("says when the community module, which uses all of them, is off", async () => {
    const plain = w.home.addRole({ name: "Newcomer", position: 1 });
    for (const name of ["auto_role", "verify_role", "bump_reminder_role"]) expect((await step(w, "zaru_role_setting", w.members.admin, set(name, plain.id))).warnings, name).toEqual([]);
    w.live().moduleFlags.community = false;
    const off = "The community module is off here, so this does nothing until it is switched on.";
    for (const name of ROLE_SETTINGS) expect(await step(w, "zaru_role_setting", w.members.admin, set(name, plain.id)), name).toMatchObject({ risk: "low", warnings: [off] });
    const done = await perform(w, "zaru_role_setting", w.members.admin, set("auto_role", plain.id));
    expect(done.outcome!.summary).toBe(`ZARU's role given on join is now <@&${plain.id}>. ${off}`);
    const gone = await perform(w, "zaru_role_setting", w.members.admin, set("auto_role", "off"));
    expect([gone.prepared.warnings, gone.outcome!.summary]).toEqual([[], "ZARU's role given on join is off"]);
  });

  it("is undone, and not to a role that has become powerful", async () => {
    const plain = w.home.addRole({ name: "Newcomer", position: 1 });
    w.live().community.autoRoleId = plain.id;
    const done = await perform(w, "zaru_role_setting", w.members.admin, set("auto_role", "off"));
    expect(w.live().community.autoRoleId).toBeNull();
    w.home.setPerms(plain.id, ["BanMembers"]);
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false });
    w.home.setPerms(plain.id, []);
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.live().community.autoRoleId).toBe(plain.id);
  });
});

describe("zaru_switch", () => {
  const flip = (name: string, on: boolean) => ({ name, on });
  const start = (name: string, on: boolean) => {
    const def = TOGGLES[name]! as { module?: string; section?: string; key?: string };
    const bag = (def.module ? w.live().moduleFlags : w.live()[def.section as "features"]) as unknown as Record<string, unknown>;
    bag[def.module ?? def.key!] = on;
  };

  it("never switches the core or admin module off", async () => {
    for (const name of ["core", "admin"]) expect(await refusal(w, "zaru_switch", w.members.owner, flip(name, false))).toMatch(/can't be switched off/);
  });

  it("makes every protection and log an alarm to switch off, and nothing to switch on", async () => {
    expect([...ALARM_SWITCHES]).toEqual(expect.arrayContaining(["anti_phishing", "log_messages", "log_members", "log_voice", "log_server", "moderation", "community"]));
    for (const name of SWITCHES.filter((n) => n !== "core" && n !== "admin")) {
      start(name, true);
      const off = await step(w, "zaru_switch", w.members.admin, flip(name, false));
      const alarm = ALARM_SWITCHES.has(name);
      expect(off, name).toMatchObject({ risk: alarm ? "confirm" : "low", effect: { alarm, lowers: alarm } });
      expect((await say(w, "zaru_switch", w.members.admin, flip(name, false), { tainted: true })).ok, name).toBe(!alarm);
      start(name, false);
      expect(await step(w, "zaru_switch", w.members.admin, flip(name, true)), name).toMatchObject({ risk: "low", effect: { raises: true, alarm: false } });
    }
  });

  it("says so on a card when the avatar gate would ban", async () => {
    for (const [action, risk] of [["kick", "low"], ["ban", "confirm"]] as const) {
      Object.assign(w.live().moderation, { joinGateAction: action, joinGateRequireAvatar: false });
      const { warnings, ...ready } = await step(w, "zaru_switch", w.members.admin, flip("join_gate_avatar", true));
      expect(ready.risk).toBe(risk);
      expect(warnings ?? []).toEqual(action === "ban" ? [expect.stringContaining("ban everyone who joins without an avatar")] : []);
    }
  });

  it("flips it and back; undoing \"on\" is an alarm again", async () => {
    start("anti_phishing", false);
    const on = await perform(w, "zaru_switch", w.members.admin, flip("anti_phishing", true));
    expect(toggleState(w.live(), "anti_phishing")).toBe(true);
    expect(await press(w, on.row!.id, w.members.admin)).toMatchObject({ ok: true, prepared: { risk: "confirm", effect: { alarm: true } } });
    const off = await perform(w, "zaru_switch", w.members.admin, flip("anti_phishing", false));
    const back = await takeBack(w, off.row!.id, w.members.admin);
    expect(back.prepared.risk).toBe("low");
    expect(toggleState(w.live(), "anti_phishing")).toBe(true);
    expect(await refusal(w, "zaru_switch", w.members.admin, flip("anti_phishing", true))).toMatch(/already on/);
  });
});

describe("zaru_text", () => {
  const text = (name: string, value: string) => ({ name, text: value });

  it("shows the exact text, saves it and puts the old one back", async () => {
    const old = w.live().community.welcomeMessage;
    const done = await perform(w, "zaru_text", w.members.admin, text("welcome_message", "Hi {user}, welcome to {server}!"));
    expect(done.prepared).toMatchObject({ risk: "low", text: "Hi {user}, welcome to {server}!" });
    expect(w.live().community.welcomeMessage).toBe("Hi {user}, welcome to {server}!");
    await takeBack(w, done.row!.id, w.members.admin);
    expect(w.live().community.welcomeMessage).toBe(old);
  });

  it("wants a card for a background, which must be public https", async () => {
    expect(await step(w, "zaru_text", w.members.admin, text("welcome_background", "https://cdn.example.com/bg.png"))).toMatchObject({ risk: "confirm", warnings: [expect.stringContaining("downloads")] });
    for (const url of ["http://cdn.example.com/bg.png", "https://127.0.0.1/bg.png", "https://10.1.2.3/bg.png", "file:///etc/passwd"]) expect(await refusal(w, "zaru_text", w.members.admin, text("welcome_background", url))).toMatch(/public https/);
  });

  it("checks the text, the colour and the length", async () => {
    expect(await refusal(w, "zaru_text", w.members.admin, text("welcome_dm", "free nitro https://dlscord-gift.com"))).toMatch(/scam/);
    expect(await refusal(w, "zaru_text", w.members.admin, text("embed_color", "blueish"))).toMatch(/hex/);
    expect(await refusal(w, "zaru_text", w.members.admin, text("welcome_heading", "x".repeat(30)))).toMatch(/24/);
    await perform(w, "zaru_text", w.members.admin, text("embed_color", "#ff5500"));
    expect(w.live().embedColor).toBe("#FF5500");
  });
});
