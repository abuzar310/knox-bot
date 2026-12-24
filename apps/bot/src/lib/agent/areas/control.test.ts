// What the area gives the core: the rules of reach.ts, its line for the model, and its job. The rules that forbid
// something hold without it (governance/*.test.ts, entry.test.ts).
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiMemberPrefs, aiPolicies } from "@knox/db";
import { logger } from "../../../logger.js";
import { resetPrefsForTests } from "../../ai-prefs.js";
import { forgetGovernance, loadGovernance, peekGovernance } from "../governance/policy-cache.js";
import { aiAllowed, aiStaysOut, hiddenAuthors, resetReachForTests, setReach } from "../reach.js";
import { createWorld, type World } from "../testing/fakes.js";
import { control } from "./control.js";

let w: World;
let changed: (guildId: string) => void;
beforeEach(async () => {
  w = createWorld();
  resetPrefsForTests();
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  Object.assign(w.client.guildConfig, { onInvalidate: (listener: typeof changed) => void (changed = listener) });
  setReach(await control.reach!(w.client));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetReachForTests();
});

const saved = (policy: object): void => {
  w.db.rows.set(aiPolicies, [{ guildId: w.guild.id, policy, version: 1, ownerId: w.guild.ownerId, ownerTold: null, updatedBy: "1", updatedAt: new Date() }]);
};
const header = (member = w.members.mod, rank = "mod") => control.header!({ guild: w.guild, member, asker: { rank } } as never);

describe("the rules", () => {
  it("follow the server's settings, from the moment they change", async () => {
    expect([await aiAllowed(w.guild, "memberAnswers", w.channels.general), await aiStaysOut(w.channels.general)]).toEqual([true, false]);
    saved({ mode: "staff", aiFreeChannelIds: [w.channels.general.id] });
    changed(w.guild.id);
    expect([await aiAllowed(w.guild, "memberAnswers", null), await aiAllowed(w.guild, "staffActions", null)]).toEqual([false, true]);
    expect([await aiStaysOut(w.channels.general), await aiStaysOut(w.threads.open), await aiStaysOut(w.channels.staff)]).toEqual([true, true, false]);
  });

  it("leave out who switched their messages off, in answers and not in staff turns", async () => {
    const { member, vip } = w.members;
    w.db.rows.set(aiMemberPrefs, [{ guildId: w.guild.id, userId: vip.id, readable: false }, { guildId: w.away.guild.id, userId: member.id, readable: false }]);
    const answers = await hiddenAuthors(w.guild, "answer", member.id);
    expect([answers.has(vip.id), answers.has(member.id)]).toEqual([true, false]);
    expect((await hiddenAuthors(w.guild, "answer", vip.id)).has(vip.id)).toBe(false);
    expect((await hiddenAuthors(w.guild, "agent", member.id)).has(vip.id)).toBe(false);
  });

  it("close everything while the database is away, or takes longer than two seconds", async () => {
    w.db.failing.on = true;
    expect([await aiAllowed(w.guild, "staffActions", null), await aiStaysOut(w.channels.general)]).toEqual([false, true]);
    expect((await hiddenAuthors(w.guild, "answer", "1")).has("2")).toBe(true);
    w.db.failing.on = false;
    vi.useFakeTimers();
    vi.spyOn(w.client.db, "select").mockReturnValue({ from: () => ({ where: () => new Promise(() => undefined) }) } as never);
    const asked = Promise.all([aiAllowed(w.guild, "memberAnswers", null), aiStaysOut(w.channels.general)]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await asked).toEqual([false, true]);
  });
});

it("the model hears that the server switched the work off, in staff's turns only", async () => {
  await loadGovernance(w.client, w.guild.id);
  expect(await header()).toEqual([]);
  saved({ mode: "answers" });
  forgetGovernance(w.client, w.guild.id);
  await loadGovernance(w.client, w.guild.id);
  expect(await header()).toEqual([expect.stringContaining("(/ai mode)")]);
  expect(await header(w.members.member, "member")).toEqual([]);
});

it("no tool of the AI reaches what saves these settings", () => {
  const AGENT = path.join(import.meta.dirname, "..");
  const reaching = fs
    .readdirSync(path.join(AGENT, "../.."), { recursive: true, encoding: "utf8" })
    .map((name) => name.replaceAll(path.sep, "/"))
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .filter((name) => {
      const code = fs.readFileSync(path.join(AGENT, "../..", name), "utf8");
      const here = name.startsWith("lib/agent/governance/") && /["']\.\/(?:access|panel)\.js["']/.test(code);
      return here || /\bsaveAiPolicy\b|governance\/(?:access|panel)\.js/.test(code);
    });
  expect(reaching.sort()).toEqual(["lib/agent/areas/control.ts", "lib/agent/governance/access.ts", "lib/agent/governance/panel.ts", "modules/admin/commands/ai.ts"]);
});

it("its job keeps every server's settings in memory", async () => {
  await control.jobs![0]!.run(w.client);
  expect(peekGovernance(w.client, w.away.guild.id)?.version).toBe(0);
  // a rule stands in the core, so nothing here may answer a turn by itself
  expect(control.before).toBeUndefined();
});
