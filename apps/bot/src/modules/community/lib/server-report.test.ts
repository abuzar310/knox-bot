import { describe, expect, it } from "vitest";
import type { Guild } from "discord.js";
import type { ServerSnapshot } from "../../../lib/server-scan.js";
import type { Analysis, TidyAction } from "../../../lib/server-brain.js";
import { TIDY_ID, isTidyButton, reportMessage, takeShownTidy, type Brain } from "./server-report.js";

const snapshot: ServerSnapshot = {
  guildId: "g1",
  name: "Test",
  memberCount: 10,
  createdDaysAgo: 100,
  boosts: 0,
  systemChannelId: null,
  rulesChannelId: null,
  publicUpdatesChannelId: null,
  afkChannelId: null,
  categories: [],
  channels: [],
  roles: [],
  bots: [],
  automodRules: [],
  features: [],
};

const brain = (tidy: TidyAction[]): Brain => {
  const analysis: Analysis = { summary: "A test server.", purposes: {}, staffRoleIds: [], issues: [], tidy, source: "ai" };
  return { snapshot, analysis, at: Date.now() };
};

const guild = { id: "g1", name: "Test" } as Guild;

/** the custom id of the Tidy button on a posted report */
function tidyButtonId(report: ReturnType<typeof reportMessage>): string {
  const buttons = report.components[0]!.toJSON().components as Array<{ custom_id?: string }>;
  return buttons.map((b) => b.custom_id ?? "").find(isTidyButton)!;
}

describe("the Tidy button applies exactly the plan its report showed (ai-chat-13)", () => {
  it("hands back the shown plan once, even after a newer scan posted a different one", () => {
    const shown: TidyAction[] = [{ action: "create_channel", name: "rules", purpose: "rules" }];
    const first = tidyButtonId(reportMessage(guild, brain(shown), "#000000"));
    // someone ran /setup scan again and the AI now proposes something else
    const second = tidyButtonId(reportMessage(guild, brain([{ action: "categorize", channelId: "c9", category: "Chat" }]), "#000000"));
    expect(first).not.toBe(second);
    expect(takeShownTidy("g1", first)).toEqual(shown);
    expect(takeShownTidy("g1", first)).toBeNull(); // a second press can't apply it twice
  });

  it("a button from before the fingerprint (or after a restart) has nothing to apply", () => {
    expect(isTidyButton(TIDY_ID)).toBe(true);
    expect(takeShownTidy("g1", TIDY_ID)).toBeNull();
    expect(takeShownTidy("g1", `${TIDY_ID}:unknown`)).toBeNull();
  });

  it("a plan shown in one server can't be applied in another", () => {
    const id = tidyButtonId(reportMessage(guild, brain([{ action: "create_channel", name: "support", purpose: "support" }]), "#000000"));
    expect(takeShownTidy("g2", id)).toBeNull();
  });
});
