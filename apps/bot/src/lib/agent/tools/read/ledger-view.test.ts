import { beforeEach, describe, expect, it } from "vitest";
import type { GuildMember } from "discord.js";
import { LEDGER_TOOL_WORDS, PERSONAL_TOOLS, isKnownTool } from "@knox/config";
import { quoted } from "../../sanitize.js";
import { areaTools } from "../../areas/index.js";
import { AGENT_TOOLS } from "../index.js";
import { actionView, undoWord, type ViewedRow, type Viewer } from "./ledger-view.js";
import { createReadWorld, type ReadWorld } from "./testing/fixture.js";

let world: ReadWorld;
beforeEach(() => {
  world = createReadWorld();
});

const viewerFor = (member: GuildMember, everything = false): Viewer => ({
  guild: world.guild,
  userId: member.id,
  everything,
  find: async (id) => {
    const channel = world.guild.channels.cache.get(id);
    return channel?.permissionsFor(member)?.has("ViewChannel") ? channel : null;
  },
});
const row = (over: Partial<ViewedRow> = {}): ViewedRow => ({
  channelId: world.channels.general.id, tool: "warn_member", requesterId: world.members.mod2.id, summary: `warn <@${world.members.member.id}>`, error: null,
  targetIds: [], createdIds: [], progressIds: [], undoState: "none", undoExpiresAt: null, undoNote: null, ...over,
});
const OTHERS = { full: false, details: false };

describe("actionView", () => {
  const writes = AGENT_TOOLS.filter((tool) => tool.risk !== "read").map((tool) => tool.name);

  it.each(writes)("%s: a sentence with ids, and no word that somebody else typed", async (tool) => {
    const { general } = world.channels;
    const input = row({ tool, summary: `do it to <@${world.members.member.id}> in <#${general.id}> as ${quoted("walnut plan")}, reason: walnut reason`, error: "walnut error", undoNote: "walnut note" });
    const view = await actionView(viewerFor(world.members.mod), input, OTHERS);
    if (PERSONAL_TOOLS.has(tool)) return expect(view).toBeNull();
    expect(view).toMatchObject({ text: `do it to <@${world.members.member.id}> in <#${general.id}> as "..."`.replace("...", "…"), undo: "not possible" });
    expect(JSON.stringify({ ...view, named: [], askedIn: null })).not.toContain("walnut");
  });

  it("the website knows every tool of the core by name, and can put a word to each that leaves a step", () => {
    const own = new Set(areaTools.map((tool) => tool.name));
    const core = AGENT_TOOLS.filter((tool) => !own.has(tool.name));
    expect(core.map((tool) => tool.name).filter((name) => !isKnownTool(name))).toEqual([]);
    expect(core.filter((tool) => tool.risk !== "read" && !LEDGER_TOOL_WORDS[tool.name]).map((tool) => tool.name)).toEqual([]);
  });

  it("shows the owner of a step their words, their error and what came of the Undo", async () => {
    const mine = row({ summary: 'rename it to "loud place"', error: 'there is already a "loud place"', undoNote: "changed since" });
    expect(await actionView(viewerFor(world.members.mod2), mine, { full: true, details: true })).toMatchObject({ text: 'rename it to "loud place"', error: 'there is already a "loud place"', note: "changed since" });
    expect(await actionView(viewerFor(world.members.mod2), mine, { full: false, details: true })).toMatchObject({ text: 'rename it to "…"', error: 'there is already a "…"' });
  });

  it("is nothing when any channel it is about is closed to the viewer, wherever the row names it", async () => {
    const { lair } = world.places;
    const { mod, owner } = world.members;
    for (const over of [{ summary: `lock <#${lair.id}>` }, { targetIds: [lair.id] }, { progressIds: [world.channels.general.id, lair.id] }, { createdIds: [lair.id] }, { summary: "archive <#433333333333333333>" }]) {
      expect(await actionView(viewerFor(mod), row(over), OTHERS), JSON.stringify(over)).toBeNull();
      expect(await actionView(viewerFor(owner, true), row(over), OTHERS)).not.toBeNull();
    }
    // asked in a closed channel: the step is shown, its place isn't
    expect(await actionView(viewerFor(mod), row({ channelId: lair.id }), OTHERS)).toMatchObject({ askedIn: null });
  });

  it("names what a step made as mentions", async () => {
    const view = await actionView(viewerFor(world.members.mod), row({ summary: 'create the role "Hosts"', createdIds: [world.roles.vip.id, world.channels.general.id, "433333333333333333"] }), OTHERS);
    expect(view!.made).toEqual([`<@&${world.roles.vip.id}>`, `<#${world.channels.general.id}>`]);
    expect(view!.named.map((channel) => channel.id)).toEqual([world.channels.general.id]);
  });
});

it("says how an Undo stands, by this clock or by the database's", () => {
  const soon = new Date(Date.now() + 60_000);
  expect(undoWord({ undoState: "available", undoExpiresAt: soon })).toBe("possible");
  expect(undoWord({ undoState: "available", undoExpiresAt: soon }, false)).toBe("too late");
  expect(undoWord({ undoState: "available", undoExpiresAt: new Date(0) })).toBe("too late");
  expect(["done", "running", "expired", "failed", "none"].map((undoState) => undoWord({ undoState, undoExpiresAt: null }))).toEqual(["already undone", "being undone", "too late", "tried and failed", "not possible"]);
});
