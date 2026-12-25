import { describe, expect, it } from "vitest";
import { findUsedInvite, inviteWithMoreUses, usedUpInvite } from "./invites.js";

const known = (entries: Array<[string, { inviterId: string | null; uses: number; maxUses: number; expiresAt?: number | null }]>) =>
  new Map(entries);

describe("findUsedInvite", () => {
  it("credits the invite whose count went up", () => {
    const before = new Map([["aaa", 3], ["bbb", 7]]);
    const now = [
      { code: "aaa", uses: 3, inviterId: "1" },
      { code: "bbb", uses: 8, inviterId: "2" },
    ];
    expect(findUsedInvite(before, known([]), now)).toEqual({ code: "bbb", inviterId: "2" });
  });

  it("credits a single-use invite that vanished on its use", () => {
    const before = new Map([["once", 0], ["open", 4]]);
    const info = known([
      ["once", { inviterId: "9", uses: 0, maxUses: 1 }],
      ["open", { inviterId: "2", uses: 4, maxUses: 0 }],
    ]);
    expect(findUsedInvite(before, info, [{ code: "open", uses: 4, inviterId: "2" }])).toEqual({ code: "once", inviterId: "9" });
  });

  it("still credits it when the delete event already took it out of the counts", () => {
    const info = known([["once", { inviterId: "9", uses: 0, maxUses: 1 }]]);
    expect(findUsedInvite(new Map(), info, [])).toEqual({ code: "once", inviterId: "9" });
  });

  it("doesn't guess when an unlimited invite vanished or two used-up invites could fit", () => {
    expect(findUsedInvite(new Map([["gone", 2]]), known([["gone", { inviterId: "1", uses: 2, maxUses: 0 }]]), [])).toBeNull();
    const two = known([
      ["x", { inviterId: "1", uses: 0, maxUses: 1 }],
      ["y", { inviterId: "2", uses: 0, maxUses: 1 }],
    ]);
    expect(findUsedInvite(new Map([["x", 0], ["y", 0]]), two, [])).toBeNull();
  });

  it("only counts an invite it never saw on its first use", () => {
    expect(findUsedInvite(new Map(), known([]), [{ code: "new", uses: 1, inviterId: "5" }])).toEqual({ code: "new", inviterId: "5" });
    expect(findUsedInvite(new Map(), known([]), [{ code: "old", uses: 12, inviterId: "5" }])).toBeNull();
  });

  it("doesn't credit a single-use invite that expired unused", () => {
    const now = 1_000_000;
    const expired = known([["once", { inviterId: "9", uses: 0, maxUses: 1, expiresAt: now - 1 }]]);
    expect(findUsedInvite(new Map([["once", 0]]), expired, [], now)).toBeNull();
    const live = known([["once", { inviterId: "9", uses: 0, maxUses: 1, expiresAt: now + 60_000 }]]);
    expect(findUsedInvite(new Map([["once", 0]]), live, [], now)).toEqual({ code: "once", inviterId: "9" });
  });

  it("an expired invite doesn't hide the one that was really used up", () => {
    const now = 1_000_000;
    const info = known([
      ["old", { inviterId: "1", uses: 0, maxUses: 1, expiresAt: now - 5_000 }],
      ["once", { inviterId: "9", uses: 0, maxUses: 1, expiresAt: null }],
    ]);
    expect(usedUpInvite(new Map([["old", 0], ["once", 0]]), info, [], now)).toEqual({ code: "once", inviterId: "9" });
  });

  it("keeps the count-went-up pass apart from the used-up guess", () => {
    // detectInviter checks the vanity URL between the two, so the guess alone must not answer the first pass
    const info = known([["once", { inviterId: "9", uses: 0, maxUses: 1 }]]);
    expect(inviteWithMoreUses(new Map([["once", 0]]), info, [])).toBeNull();
    expect(usedUpInvite(new Map([["once", 0]]), info, [])).toEqual({ code: "once", inviterId: "9" });
  });
});
