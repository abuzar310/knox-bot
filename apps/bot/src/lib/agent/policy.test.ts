import { describe, expect, it } from "vitest";
import { parseGuildSettings } from "@knox/config";
import { logChannelReached, riskForEffect, stepEffect, zaruLogChannelIds } from "./policy.js";
import { createWorld } from "./testing/fakes.js";
import type { RiskClass, StepEffect } from "./types.js";

describe("riskForEffect follows the consequence table", () => {
  it.each<[string, Partial<StepEffect>, RiskClass]>([
    ["raises a protection", { raises: true }, "low"],
    ["raises a protection on many channels", { raises: true, fanout: 50 }, "low"],
    ["restores a recorded state on one target", { lowers: true, restores: true }, "low"],
    ["restores a recorded state on several targets", { lowers: true, restores: true, fanout: 2 }, "confirm"],
    ["grants power or access", { grants: true }, "confirm"],
    ["grants while restoring", { grants: true, lowers: true, restores: true }, "confirm"],
    ["grants while raising", { grants: true, raises: true }, "confirm"],
    ["lowers a protection with nothing recorded", { lowers: true }, "confirm"],
    ["lowers one thing and raises another", { lowers: true, raises: true }, "confirm"],
    ["destroys something", { destroys: true }, "confirm"],
    ["punishes a member", { punishes: true }, "confirm"],
    ["switches off or moves an alarm", { alarm: true, lowers: true }, "confirm"],
    ["touches several targets", { fanout: 2 }, "confirm"],
    ["makes one reversible change", {}, "low"],
  ])("%s", (_name, effect, risk) => {
    expect(riskForEffect(stepEffect(effect))).toBe(risk);
  });
});

describe("stepEffect", () => {
  it("fills in everything else", () => {
    expect(stepEffect({ raises: true })).toEqual({ grants: false, lowers: false, raises: true, destroys: false, punishes: false, fanout: 1, restores: false, alarm: false, access: [] });
  });
});

describe("zaruLogChannelIds", () => {
  it("collects the log channel, every log stream, the ticket log and modmail", () => {
    const settings = parseGuildSettings({});
    expect(zaruLogChannelIds(settings).size).toBe(0);
    settings.logChannelId = "1";
    Object.assign(settings.features, {
      logMessageChannelId: "2",
      logMemberChannelId: "3",
      logJoinChannelId: "4",
      logServerChannelId: "5",
      logVoiceChannelId: "6",
      moneyLogChannelId: "7",
      ticketLogChannelId: "8",
      modmailChannelId: "9",
    });
    expect([...zaruLogChannelIds(settings)].sort()).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
  });
});

describe("logChannelReached", () => {
  it("names the log channel a change to a channel, a thread or a category would reach", () => {
    const w = createWorld();
    const { log, category, general } = w.channels;
    const reached = (id: string) => logChannelReached(w.guild.channels.cache.get(id)!, w.settings);
    expect(reached(log.id)).toBe(log.id);
    expect(reached(general.id)).toBeNull();
    expect(reached(w.home.addThread({ name: "in the log", parentId: log.id }).id)).toBe(log.id);
    expect(reached(w.threads.open.id)).toBeNull();
    const follows = w.home.addChannel({ name: "follows", parentId: category.id });
    const apart = w.home.addChannel({ name: "apart", parentId: category.id, overwrites: [{ id: w.guild.id, deny: ["ViewChannel"] }] });
    w.settings.logChannelId = apart.id;
    expect(reached(category.id)).toBeNull();
    w.settings.features.modmailChannelId = follows.id;
    expect(reached(category.id)).toBe(follows.id);
    w.settings.features.modmailChannelId = w.threads.open.id;
    expect(reached(general.id)).toBe(w.threads.open.id);
  });
});
