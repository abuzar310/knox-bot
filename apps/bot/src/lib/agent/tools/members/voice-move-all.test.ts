import { ChannelType, type VoiceChannel } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { toolWorld, type ToolWorld } from "./testing/world.js";

vi.mock("./index.js", async (original) => {
  const real = await original<typeof import("./index.js")>();
  return { ...real, MEMBER_TOOLS: [...real.MEMBER_TOOLS, ...(await import("./voice-move-all.js")).VOICE_MOVE_TOOLS] };
});

let w: ToolWorld;
let lounge: VoiceChannel;
let event: VoiceChannel;
beforeEach(() => {
  w = toolWorld();
  lounge = w.channels.voice as VoiceChannel;
  event = w.home.addChannel({ name: "Event", type: ChannelType.GuildVoice }) as unknown as VoiceChannel;
});
afterEach(() => clearAgentRuntimeForTests());

const move = { from: "Lounge", to: "Event" };
const MOVER = ["ViewChannel", "Connect", "MoveMembers"] as const;
const names = () => ({ from: `<#${lounge.id}>`, to: `<#${event.id}>` });
const at = (who: { id: string }) => `<@${who.id}>`;
const sit = (...members: Array<ToolWorld["members"]["member"]>) => members.forEach((m) => w.voice(m, lounge));
/** members can't open the event channel by themselves */
const staffOnly = (...also: Array<{ id: string }>) =>
  w.home.setOverwrites(event.id, [{ id: w.guild.id, deny: ["Connect"] }, ...[w.roles.mod, w.me, ...also].map(({ id }) => ({ id, allow: [...MOVER] }))]);

describe("voice_move_all", () => {
  it("one person who can open the other channel goes at once, and back again", async () => {
    sit(w.members.member);
    const ran = await w.run("voice_move_all", move, w.members.mod);
    expect(ran).toMatchObject({ ok: true, undoable: true, line: `✅ moved 1 member to ${names().to}` });
    expect((await w.prepare("voice_move_all", { from: "Event", to: "Lounge" }, w.members.mod)).prepared).toMatchObject({ risk: "low", summary: `move ${at(w.members.member)} from ${names().to} to ${names().from}` });
    expect(await w.undo(ran, w.members.mod)).toMatchObject({ ok: true, risk: "low" });
    expect(w.members.member.voice.channelId).toBe(lounge.id);
  });

  it("one person who can't open it waits for a card that names them", async () => {
    staffOnly();
    sit(w.members.member);
    const step = await w.prepare("voice_move_all", move, w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: true, access: [`${at(w.members.member)} can't open ${names().to} on their own; being moved lets them in`] } });
    expect((await w.approve(step)).ok).toBe(true);
    expect(w.members.member.voice.channelId).toBe(event.id);
  });

  it("two people are a card, and only the one without access is named", async () => {
    const helper = w.home.addMember({ username: "helper" });
    staffOnly(helper);
    sit(w.members.member, helper);
    const step = await w.prepare("voice_move_all", move, w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", count: 2, velocity: [{ kind: "members" }] });
    expect(step.prepared.effect!.access).toEqual([expect.not.stringContaining(helper.id)]);
    expect(step.prepared.effect!.access[0]).toContain(at(w.members.member));
  });

  it("two people with access are a card as well, and Undo moves back whoever is still there", async () => {
    sit(w.members.member, w.members.vip);
    const step = await w.prepare("voice_move_all", move, w.members.mod);
    expect(step.prepared).toMatchObject({ risk: "confirm", effect: { grants: false, access: [], fanout: 2 } });
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe(`moved 2 members to ${names().to}`);
    w.voice(w.members.vip, null);
    const undone = await w.undo(ran, w.members.mod);
    expect(undone).toMatchObject({ ok: true, prepared: { warnings: [`ℹ️ 1 left out: not in ${names().to} any more, or at or above you`] } });
    expect(w.members.member.voice.channelId).toBe(lounge.id);
    expect(w.members.vip.voice.channelId).toBeNull();
  });

  it("the Undo is a card too when they can't open the old channel any more, and names them", async () => {
    sit(w.members.member);
    const ran = await w.run("voice_move_all", move, w.members.mod);
    w.home.setOverwrites(lounge.id, [{ id: w.guild.id, deny: ["Connect"] }, ...[w.roles.mod, w.me].map(({ id }) => ({ id, allow: [...MOVER] }))]);
    const { prepared } = await w.prepareUndo(ran, w.members.mod);
    expect(prepared).toMatchObject({ risk: "confirm", effect: { restores: true, grants: true, access: [`${at(w.members.member)} can't open ${names().from} on their own; being moved lets them in`] } });
    expect((await w.undo(ran, w.members.mod)).ok).toBe(true);
    expect(w.members.member.voice.channelId).toBe(lounge.id);
  });

  it("bots, the owner and members at or above the asker stay; the asker goes along, the owner too", async () => {
    sit(w.members.mod, w.members.member, w.members.mod2, w.members.admin, w.members.owner, w.members.bot);
    const mod = await w.prepare("voice_move_all", { from: "mine", to: "Event" }, w.members.mod);
    expect(mod.prepared.targets.map((t) => t.id).sort()).toEqual([w.members.mod.id, w.members.member.id].sort());
    expect(mod.prepared.warnings).toEqual(["ℹ️ 4 stay: bots, or at or above you"]);
    const owner = await w.prepare("voice_move_all", { from: "mine", to: "Event" }, w.members.owner);
    expect(owner.prepared.targets).toHaveLength(5);
  });

  it("a channel with a limit gets a warning, and whoever Discord refuses is counted", async () => {
    w.home.raw.channels.get(event.id)!.user_limit = 1;
    (event as any).userLimit = 1;
    sit(w.members.member, w.members.vip);
    const step = await w.prepare("voice_move_all", move, w.members.mod);
    expect(step.prepared.warnings).toEqual([`${names().to} is set to 1 member, and this goes over it.`]);
    w.rest.fail("PATCH", new RegExp(`/members/${w.members.vip.id}$`), 40_002);
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe(`moved 1 member to ${names().to}; 1 stayed (Discord refused 1)`);
  });

  it("only who was there when the card was made, and is still there, goes", async () => {
    sit(w.members.member, w.members.vip);
    const step = await w.prepare("voice_move_all", move, w.members.mod);
    const late = w.home.addMember({ username: "late" });
    sit(late);
    w.voice(w.members.vip, null);
    const ran = await w.approve(step);
    expect(ran.outcome!.summary).toBe(`moved 1 member to ${names().to}`);
    expect(late.voice.channelId).toBe(lounge.id);
  });

  it("someone who can't open it any more, and isn't named on the card, stays", async () => {
    sit(w.members.member, w.members.vip);
    const step = await w.prepare("voice_move_all", move, w.members.mod);
    staffOnly();
    const ran = await w.approve(step);
    expect(ran).toMatchObject({ ok: false, line: expect.stringContaining("None of them are still there") });
    expect(w.members.member.voice.channelId).toBe(lounge.id);
  });

  it("needs the asker's and ZARU's permissions in both channels, and people to move", async () => {
    expect(await w.refusal("voice_move_all", move, w.members.mod)).toBe(`Nobody is in ${names().from}.`);
    expect(await w.refusal("voice_move_all", { from: "mine", to: "Event" }, w.members.mod)).toContain("aren't in a voice channel");
    sit(w.members.member);
    expect(await w.refusal("voice_move_all", { from: "Lounge", to: "Lounge" }, w.members.mod)).toBe("That's the same channel.");
    w.home.setOverwrites(event.id, [{ id: w.roles.mod.id, deny: ["MoveMembers"] }]);
    expect(await w.refusalCode("voice_move_all", move, w.members.mod)).toBe("asker_permission");
    w.home.setOverwrites(event.id, [{ id: w.roles.mod.id, deny: ["ViewChannel"] }]);
    expect(await w.refusalCode("voice_move_all", { from: "Lounge", to: `<#${event.id}>` }, w.members.mod)).toBe("not_found");
    sit(w.members.admin);
    w.voice(w.members.member, null);
    w.home.setOverwrites(event.id, []);
    expect(await w.refusal("voice_move_all", move, w.members.mod)).toContain("Nobody in there can be moved for you");
  });
});
