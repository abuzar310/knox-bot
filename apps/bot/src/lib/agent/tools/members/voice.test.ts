import { ChannelType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

let w: ToolWorld;
beforeEach(() => {
  w = toolWorld();
  w.voice(w.members.member, w.channels.voice);
});
afterEach(() => clearAgentRuntimeForTests());

const at = (who: { id: string }) => `<@${who.id}>`;
const act = (who: { id: string } | "me", action: string, channel = "") => ({ member: who === "me" ? "me" : at(who), action, channel });

describe("voice_action", () => {
  it("mute, deafen and disconnect are punishments on a card; muting again is refused", async () => {
    const step = await w.prepare("voice_action", act(w.members.member, "mute"), w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { punishes: true }, velocity: [{ kind: "punish" }] });
    const ran = await w.approve(step);
    expect(ran.line).toBe(`✅ muted ${at(w.members.member)} in voice`);
    expect(w.members.member.voice.serverMute).toBe(true);
    expect(await w.refusalCode("voice_action", act(w.members.member, "mute"), w.members.mod)).toBe("invalid");
    expect((await w.prepare("voice_action", act(w.members.member, "disconnect"), w.members.mod)).prepared).toMatchObject({ risk: "confirm", irreversible: "they can join again themselves" });
  });

  it("unmuting lifts a punishment, so it waits for a card; undoing ZARU's own mute runs at once", async () => {
    const muted = await w.run("voice_action", act(w.members.member, "mute"), w.members.mod);
    expect((await w.prepare("voice_action", act(w.members.member, "unmute"), w.members.mod)).prepared).toMatchObject({ risk: "confirm", effect: { lowers: true, restores: false } });
    expect(await w.undo(muted, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(w.members.member.voice.serverMute).toBe(false);
  });

  it("undoing an unmute mutes them again, on a card", async () => {
    w.voice(w.members.member, w.channels.voice, { mute: true });
    const ran = await w.run("voice_action", act(w.members.member, "unmute"), w.members.mod);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "confirm" });
    expect(w.members.member.voice.serverMute).toBe(true);
  });

  it("a move runs at once and goes back only while they are still where ZARU put them", async () => {
    const second = w.home.addChannel({ name: "Quiet", type: ChannelType.GuildVoice });
    const ran = await w.run("voice_action", act(w.members.member, "move", "Quiet"), w.members.mod);
    expect(ran.line).toBe(`✅ moved ${at(w.members.member)} to <#${second.id}>`);
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(w.members.member.voice.channelId).toBe(w.channels.voice.id);

    const again = await w.run("voice_action", act(w.members.member, "move", "Quiet"), w.members.mod);
    w.voice(w.members.member, null);
    expect(await w.undoRefusal(again, w.members.mod)).toContain("isn't in voice");
  });

  it("staff may move themselves, but not mute themselves", async () => {
    w.home.addChannel({ name: "Quiet", type: ChannelType.GuildVoice });
    w.voice(w.members.mod, w.channels.voice);
    w.voice(w.members.owner, w.channels.voice);
    expect((await w.prepare("voice_action", act("me", "move", "Quiet"), w.members.mod)).prepared.risk).toBe("low");
    expect((await w.prepare("voice_action", act("me", "move", "Quiet"), w.members.owner)).prepared.risk).toBe("low");
    await expect(w.prepare("voice_action", act("me", "mute"), w.members.mod)).rejects.toThrow();
  });

  it("needs the permission in the room, and Connect in the one they go to", async () => {
    // the standard mod role has no Deafen Members
    expect(await w.refusalCode("voice_action", act(w.members.member, "deafen"), w.members.mod)).toBe("asker_permission");
    w.home.addChannel({ name: "Closed", type: ChannelType.GuildVoice, overwrites: [{ id: w.roles.mod.id, deny: ["Connect"] }] });
    expect(await w.refusalCode("voice_action", act(w.members.member, "move", "Closed"), w.members.mod)).toBe("asker_permission");
    expect((await w.prepare("voice_action", act(w.members.member, "deafen"), w.members.admin)).prepared.risk).toBe("confirm");
  });

  it("someone in a room the asker can't see counts as not in voice, for the Undo too", async () => {
    const nobody = await w.refusal("voice_action", act(w.members.vip, "mute"), w.members.mod);
    const ran = await w.run("voice_action", act(w.members.member, "mute"), w.members.mod);
    w.home.setOverwrites(w.channels.voice.id, [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }]);
    expect(await w.refusal("voice_action", act(w.members.member, "mute"), w.members.mod)).toBe(nobody.replace(at(w.members.vip), at(w.members.member)));
    expect(await w.undoRefusal(ran, w.members.mod)).toContain("isn't in voice now where you can see it");
  });

  it("refuses who isn't in voice, higher members, and a protected role for the punishing actions only", async () => {
    expect(await w.refusalCode("voice_action", act(w.members.vip, "mute"), w.members.mod)).toBe("invalid");
    w.voice(w.members.mod2, w.channels.voice);
    expect(await w.refusalCode("voice_action", act(w.members.mod2, "disconnect"), w.members.mod)).toBe("hierarchy");
    w.home.addChannel({ name: "Quiet", type: ChannelType.GuildVoice });
    w.settings.features.protectedRoleIds = [w.roles.member.id];
    expect(await w.refusalCode("voice_action", act(w.members.member, "mute"), w.members.mod)).toBe("protected");
    expect((await w.prepare("voice_action", act(w.members.member, "move", "Quiet"), w.members.mod)).prepared.risk).toBe("low");
  });
});
