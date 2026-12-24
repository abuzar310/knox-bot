import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentCaps, agentFlag, envFileFlag } from "./flags.js";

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
