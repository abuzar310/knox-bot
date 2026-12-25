import { ChannelType, GuildScheduledEventEntityType } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearAgentRuntimeForTests } from "../../runtime.js";
import { ZARU_PERMS, contextFor } from "../../testing/fakes.js";
import { createEvent } from "./events.js";
import { contentWorld, perform, press, refusal, step, takeBack, type ContentWorld } from "./testing/harness.js";

let w: ContentWorld;
beforeEach(() => {
  w = contentWorld();
});
afterEach(clearAgentRuntimeForTests);

const inHours = (hours: number) => new Date(Math.floor(Date.now() / 1000) * 1000 + hours * 3_600_000).toISOString();
const event = (over: object = {}) => ({ name: "Game night", start: inHours(5), minutes: 90, channel: "", location: "the park", description: "Bring snacks", ...over });

describe("create_event", () => {
  it("creates it and is undone by deleting it, while it hasn't started", async () => {
    const start = inHours(5);
    const done = await perform(w, "create_event", w.members.admin, event({ start }));
    expect(done.prepared).toMatchObject({ risk: "low", text: "Game night\nthe park\nBring snacks" });
    const call = w.rest.find("POST", /scheduled-events/)!;
    expect(call.reason).toMatch(new RegExp(`^ZARU AI · ${w.members.admin.id}`));
    expect(call.body).toMatchObject({ name: "Game night", entity_type: GuildScheduledEventEntityType.External, entity_metadata: { location: "the park" }, scheduled_start_time: start, scheduled_end_time: new Date(Date.parse(start) + 90 * 60_000).toISOString() });
    const { id } = done.outcome!.created![0]!;
    const back = await takeBack(w, done.row!.id, w.members.admin);
    expect(back.prepared).toMatchObject({ risk: "low", targets: [{ kind: "event", id }] });
    expect(w.events.size).toBe(0);
  });

  it("says when the server has a hundred already", async () => {
    w.rest.fail("POST", /scheduled-events/, 30038);
    expect((await perform(w, "create_event", w.members.admin, event())).executed.line).toMatch(/100 planned events/);
  });

  it("leaves an event that has started, or is gone, alone", async () => {
    const done = await perform(w, "create_event", w.members.admin, event());
    const row = [...w.events.values()][0]!;
    row.status = 2;
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("already started") });
    w.events.clear();
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: false, error: expect.stringContaining("already gone") });
  });

  it("leaves an event alone that someone changed since", async () => {
    const done = await perform(w, "create_event", w.members.admin, event());
    const row = [...w.events.values()][0]!;
    for (const change of [{ name: "Movie night" }, { description: "Bring a chair" }, { description: null }, { scheduled_start_time: inHours(6) }]) {
      const before = { ...row };
      Object.assign(row, change);
      expect(await press(w, done.row!.id, w.members.admin), JSON.stringify(change)).toMatchObject({ ok: false, error: expect.stringContaining("someone changed that event") });
      Object.assign(row, before);
    }
    // Discord keeps whole seconds, and says "no description" in two ways
    row.scheduled_start_time = new Date(Date.parse(row.scheduled_start_time) + 400).toISOString();
    expect(await press(w, done.row!.id, w.members.admin)).toMatchObject({ ok: true });
    const plain = await perform(w, "create_event", w.members.admin, event({ name: "Plain", description: "" }));
    [...w.events.values()].at(-1)!.description = "";
    expect(await press(w, plain.row!.id, w.members.admin)).toMatchObject({ ok: true });
    // an action from before the name was written down is still undone
    row.name = "Movie night";
    const old = { eventId: row.id, startAt: row.scheduled_start_time };
    expect((await createEvent.prepareUndo!(old, await contextFor(w, w.members.admin))).targets).toEqual([expect.objectContaining({ id: row.id })]);
  });

  it("checks Create Events for the asker and for ZARU, not Manage Events", async () => {
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "ManageEvents"]);
    expect(await refusal(w, "create_event", w.members.admin, event())).toMatch(/You need \*\*Create Events/);
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "CreateEvents"]);
    expect((await step(w, "create_event", w.members.admin, event())).risk).toBe("low");
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((p) => p !== "CreateEvents"));
    expect(await refusal(w, "create_event", w.members.admin, event())).toMatch(/ZARU.*Create Events/);
  });

  it("takes a voice or stage channel the asker can join, or a place, never both", async () => {
    const stage = w.home.addChannel({ name: "Town Hall", type: ChannelType.GuildStageVoice });
    await perform(w, "create_event", w.members.admin, event({ channel: "Town Hall", location: "" }));
    expect(w.rest.find("POST", /scheduled-events/)!.body).toMatchObject({ channel_id: stage.id, entity_type: GuildScheduledEventEntityType.StageInstance });
    expect(await refusal(w, "create_event", w.members.admin, event({ channel: "Lounge" }))).toMatch(/either/);
    expect(await refusal(w, "create_event", w.members.admin, event({ location: "" }))).toMatch(/either/);
    expect(await refusal(w, "create_event", w.members.admin, event({ channel: "general", location: "" }))).toMatch(/can't find|voice/);
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "CreateEvents"]);
    w.home.addChannel({ name: "Closed", type: ChannelType.GuildVoice, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }, { id: w.roles.zaru.id, allow: ["ViewChannel"] }] });
    expect(await refusal(w, "create_event", w.members.admin, event({ channel: "Closed", location: "" }))).toMatch(/can't find|no channel/i);
  });

  it("a stage event takes what a stage moderator has, for the asker and for ZARU", async () => {
    w.home.addChannel({ name: "Town Hall", type: ChannelType.GuildStageVoice });
    const stage = event({ channel: "Town Hall", location: "" });
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "CreateEvents", "ManageChannels", "MoveMembers"]);
    expect(await refusal(w, "create_event", w.members.admin, stage)).toMatch(/You need \*\*Mute Members/);
    expect((await step(w, "create_event", w.members.admin, event({ channel: "Lounge", location: "" }))).risk).toBe("low");
    w.home.setPerms(w.roles.admin.id, ["ManageGuild", "CreateEvents", "ManageChannels", "MoveMembers", "MuteMembers"]);
    expect((await step(w, "create_event", w.members.admin, stage)).risk).toBe("low");
    w.home.setPerms(w.roles.zaru.id, ZARU_PERMS.filter((perm) => perm !== "MoveMembers"));
    expect(await refusal(w, "create_event", w.members.admin, stage)).toMatch(/ZARU.*Move Members/);
  });

  it("wants a real time with its offset, and clean text", async () => {
    expect(await refusal(w, "create_event", w.members.admin, event({ start: "tomorrow" }))).toMatch(/date and time/);
    expect(await refusal(w, "create_event", w.members.admin, event({ start: "2030-01-01T18:00:00" }))).toMatch(/offset/);
    expect(await refusal(w, "create_event", w.members.admin, event({ start: inHours(-1) }))).toMatch(/already past/);
    expect(await refusal(w, "create_event", w.members.admin, event({ description: "join https://dlscord-gift.com/x" }))).toMatch(/scam/);
    expect(await refusal(w, "create_event", w.members.admin, event({ minutes: 5 }))).toMatch(/15 minutes/);
  });
});
