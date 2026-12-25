import { describe, expect, it, vi } from "vitest";
import type { ChannelInfo } from "../../../lib/server-scan.js";
import type { Brain } from "../lib/server-report.js";
import { publicReport } from "./guild-join.js";

vi.mock("../../../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

function channel(id: string, name: string, everyoneCanView: boolean, parentId: string | null = null): ChannelInfo {
  return {
    id,
    name,
    kind: "text",
    parentId,
    parentName: null,
    topic: null,
    position: 0,
    nsfw: false,
    everyoneCanView,
    everyoneCanSend: everyoneCanView,
    lastActivityDays: 1,
  };
}

function brain(channels: ChannelInfo[], summary: string, issues: string[]): Brain {
  return {
    at: 0,
    snapshot: {
      guildId: "g1",
      name: "Test",
      memberCount: 10,
      createdDaysAgo: 1,
      boosts: 0,
      systemChannelId: null,
      rulesChannelId: null,
      publicUpdatesChannelId: null,
      afkChannelId: null,
      categories: [
        { id: "cat-staff", name: "Staff Area", position: 0 },
        { id: "cat-main", name: "Main", position: 1 },
      ],
      channels,
      roles: [],
      bots: [],
      automodRules: [],
      features: [],
    },
    analysis: {
      summary,
      purposes: Object.fromEntries(channels.map((c) => [c.id, c.everyoneCanView ? "general" : "logs"])),
      staffRoleIds: [],
      issues,
      tidy: [],
      source: "ai",
    },
  };
}

describe("publicReport", () => {
  const channels = [
    channel("100", "general", true, "cat-main"),
    channel("200", "mod-logs", false, "cat-staff"),
    channel("300", "admin-chat", false, "cat-staff"),
  ];

  it("leaves hidden channels out of the lists and drops lines that name them", () => {
    const full = brain(channels, "A small gaming server; the staff talk in #admin-chat.", [
      "There is no rules channel.",
      "#mod-logs has had no message for 90 days.",
      "The Staff Area category is cluttered.",
    ]);
    const shown = publicReport(full);
    expect(Object.keys(shown.analysis.purposes)).toEqual(["100"]);
    expect(shown.analysis.summary).toBe("");
    expect(shown.analysis.issues).toEqual(["There is no rules channel."]);
    // the buttons act on the remembered report, which keeps everything
    expect(Object.keys(full.analysis.purposes)).toEqual(["100", "200", "300"]);
    expect(shown.snapshot).toBe(full.snapshot);
  });

  it("keeps a summary that names only public places, and changes nothing without hidden channels", () => {
    const shown = publicReport(brain(channels, "A small gaming server with one busy #general.", []));
    expect(shown.analysis.summary).toBe("A small gaming server with one busy #general.");
    const open = brain([channel("100", "general", true)], "Mentions mod-logs", []);
    expect(publicReport(open)).toBe(open);
  });
});
