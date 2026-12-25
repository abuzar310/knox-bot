import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_LIMITS, DEEP_LIMITS, agentCaps, agentFlag, answerSettings, envFileFlag, isNamedHome, ownsPolicy, showsHostSpend } from "./flags.js";
import { createWorld } from "./testing/fakes.js";

describe("AI_AGENT", () => {
  it.each([
    [undefined, "on"],
    [" ON ", "on"],
    ["off", "off"],
    ["members", "members"],
    ["staff", "staff"],
    // a typo in the rollback line
    ["offf", "off"],
    ["cursor", "off"],
  ])("%s means %s", (value, flag) => expect(agentFlag({ AI_AGENT: value })).toBe(flag));

  it("is not set by the name Claude Code leaves in its terminals", () => {
    for (const name of ["claude-code_2-1-358_agent", "claude-code"]) expect(agentFlag({ AI_AGENT: name })).toBe("on");
  });

  it("is read from the --env-file files then, the last one first", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "zaru-flags-"));
    const file = (name: string, text: string) => {
      writeFileSync(path.join(dir, name), text);
      return path.join(dir, name);
    };
    const [off, staff, none] = [file("a.env", 'X=1\r\nAI_AGENT="off"\r\n'), file("b.env", "AI_AGENT=staff\n"), file("c.env", "X=1\n")];
    expect(envFileFlag([])).toBeUndefined();
    expect(envFileFlag([`--env-file=${off}`])).toBe("off");
    expect(envFileFlag(["--no-warnings", "--env-file", off, "--env-file-if-exists", path.join(dir, "missing.env")])).toBe("off");
    expect(envFileFlag([`--env-file=${off}`, `--env-file=${staff}`, `--env-file=${none}`])).toBe("staff");
  });
});

describe("agentCaps", () => {
  it("logs expired cards only when asked to", () => {
    expect(agentCaps({}).logExpired).toBe(false);
    expect(agentCaps({ AI_LOG_EXPIRED: "yes" }).logExpired).toBe(true);
  });
});

describe("whose server it is", () => {
  const { guild, away } = createWorld();
  it("goes by the host's line, and without one by the Owner role; it is never guessed", () => {
    expect([isNamedHome(guild, { AI_HOME_GUILDS: guild.id }), isNamedHome(away.guild, { AI_HOME_GUILDS: guild.id }), showsHostSpend(away.guild, { AI_HOME_GUILDS: guild.id })]).toEqual([true, false, false]);
    expect(isNamedHome(away.guild, {})).toBe(false);
  });

  it("the host's accounts count for the settings there and nowhere else", () => {
    const env = { AI_HOME_GUILDS: guild.id, AI_POLICY_OWNER_IDS: "123456789012345678, 223456789012345678" };
    expect([ownsPolicy(guild, "223456789012345678", env), ownsPolicy(away.guild, "223456789012345678", env), ownsPolicy(guild, "323456789012345678", env)]).toEqual([true, false, false]);
    expect(ownsPolicy(guild, "223456789012345678", { AI_HOME_GUILDS: guild.id })).toBe(false);
  });
});

describe("answerSettings", () => {
  it("has a default for every line, and keeps it when a line can't be read", () => {
    const usual = { deepDailyUsd: 0.6, answerThreads: true, burstMs: 1_200 };
    expect(answerSettings({})).toEqual(usual);
    expect(answerSettings({ AI_DEEP_DAILY_USD: "lots", AI_ANSWER_THREADS: "maybe", AI_BURST_MS: "-5" })).toEqual(usual);
    expect(answerSettings({ AI_BURST_MS: "60000" }).burstMs).toBe(1_200);
  });

  it("can switch each of them off", () => {
    expect(answerSettings({ AI_DEEP_DAILY_USD: "0", AI_ANSWER_THREADS: "off", AI_BURST_MS: "0" })).toEqual({ deepDailyUsd: 0, answerThreads: false, burstMs: 0 });
  });

  it("gives a deep answer no more steps than an ordinary one", () => {
    expect([DEEP_LIMITS.maxImmediateWrites, DEEP_LIMITS.maxQueuedSteps]).toEqual([AGENT_LIMITS.answer.maxImmediateWrites, 0]);
  });
});
