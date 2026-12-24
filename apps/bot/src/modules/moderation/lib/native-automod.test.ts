import { beforeEach, describe, expect, it } from "vitest";
import { BLOCKED_WORDS_RULE } from "../../../lib/safety/blocked-words.js";
import { createWorld, type World } from "../../../lib/agent/testing/fakes.js";
import { syncBlockedWordsRule } from "./native-automod.js";

const RULES = /^\/guilds\/\d+\/auto-moderation\/rules(?:\/\d+)?$/;
const RULE_ID = "900000000000000001";

let w: World;
let rule: Record<string, unknown> | null;
beforeEach(() => {
  w = createWorld();
  rule = null;
  const base = () => ({ id: RULE_ID, guild_id: w.guild.id, creator_id: w.me.id, event_type: 1, trigger_type: 1, trigger_metadata: {}, actions: [], exempt_roles: [], exempt_channels: [], enabled: true, name: BLOCKED_WORDS_RULE });
  w.rest.on("GET", RULES, () => (rule ? [rule] : []));
  w.rest.on("POST", RULES, (c) => (rule = { ...base(), ...c.body }));
  w.rest.on("PATCH", RULES, (c) => (rule = { ...rule, ...c.body }));
  w.rest.on("DELETE", RULES, () => void (rule = null));
});

const sync = (words: string[], auditReason?: string) => {
  w.settings.moderation.blockedWords = words;
  return syncBlockedWordsRule(w.guild, w.settings, w.client.guildConfig.peek(w.guild.id)!.permissionRows, "mod#1", auditReason);
};
const last = () => w.rest.writes(RULES).at(-1)!;

describe("the blocked-words rule", () => {
  it("is created, updated and removed with the list, and says who changed it", async () => {
    expect(await sync([])).toBe("No blocked words.");
    expect(await sync(["badword"])).toBe("Blocked-words rule created: 1 entries.");
    expect(last()).toMatchObject({ method: "POST", reason: "Blocked words set by mod#1", body: { trigger_metadata: { keyword_filter: expect.any(Array) }, exempt_roles: [w.roles.mod.id, w.roles.admin.id] } });
    expect(await sync(["badword", "worse"])).toBe("Blocked-words rule updated: 2 entries.");
    expect(last()).toMatchObject({ method: "PATCH", reason: "Blocked words updated by mod#1" });
    expect(await sync([])).toBe("The blocked-words rule was removed.");
    expect(last()).toMatchObject({ method: "DELETE", reason: "Blocked words cleared by mod#1" });
  });

  it("gives Discord the reason it is given instead", async () => {
    for (const words of [["badword"], ["badword", "worse"], []]) {
      await sync(words, "tag · words");
      expect(last().reason).toBe("tag · words");
    }
    expect(w.rest.writes(RULES).map((c) => c.method)).toEqual(["POST", "PATCH", "DELETE"]);
  });
});
