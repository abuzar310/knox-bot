import { describe, expect, it, vi } from "vitest";
import { confessionProblem, mayConfess } from "./confess.js";

vi.mock("../../../logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const all = { scamLinks: true, invites: true, blockedWords: ["badword"] };
const scam = (text: string) => text.includes("free-nitro.example");

describe("confessionProblem", () => {
  it("lets an ordinary confession through", () => {
    expect(confessionProblem("I still sleep with a night light", all, scam)).toBeNull();
  });

  it("holds back a scam link, an invite and a blocked word, as automod would for the member", () => {
    expect(confessionProblem("claim it at https://free-nitro.example/gift", all, scam)).toMatch(/scam/);
    expect(confessionProblem("join discord.gg/abc123 now", all, scam)).toMatch(/invite/i);
    expect(confessionProblem("you are a BADWORD", all, scam)).toMatch(/blocks/);
  });

  it("follows the server's own switches", () => {
    const relaxed = { scamLinks: false, invites: false, blockedWords: [] };
    expect(confessionProblem("join discord.gg/abc123 at https://free-nitro.example", relaxed, scam)).toBeNull();
  });

  it("matches a blocked word as a word, not inside another one", () => {
    expect(confessionProblem("badwordsmith is my handle", all, scam)).toBeNull();
  });
});

describe("mayConfess", () => {
  const member = { timedOut: false, canView: true, canSend: true, openToAll: true };

  it("lets a member post in a read-only feed that only ZARU writes in", () => {
    expect(mayConfess({ ...member, canSend: false, openToAll: false })).toBe(true);
  });

  it("keeps out a member barred from a channel others can write in (a mute role, their own overwrite)", () => {
    expect(mayConfess({ ...member, canSend: false })).toBe(false);
    expect(mayConfess(member)).toBe(true);
  });

  it("keeps out a timed-out member, and one who can't see the channel", () => {
    expect(mayConfess({ ...member, timedOut: true })).toBe(false);
    expect(mayConfess({ ...member, timedOut: true, openToAll: false })).toBe(false);
    expect(mayConfess({ ...member, canView: false, openToAll: false })).toBe(false);
  });
});
