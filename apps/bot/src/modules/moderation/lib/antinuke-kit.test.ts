import { describe, expect, it } from "vitest";
import { antiNukeChangeRefusal } from "./antinuke-kit.js";

const on = { antiNuke: true, antiNukeWhitelist: ["friend"] };
const admin = { isOwner: false };
const owner = { isOwner: true };

describe("antiNukeChangeRefusal", () => {
  it("lets an admin make anti-nuke stricter", () => {
    expect(antiNukeChangeRefusal({ antiNuke: false, antiNukeWhitelist: [] }, { antiNuke: true, antiNukeWhitelist: [] }, admin)).toBeNull();
    expect(antiNukeChangeRefusal(on, { antiNuke: true, antiNukeWhitelist: [] }, admin)).toBeNull();
    expect(antiNukeChangeRefusal(on, on, admin)).toBeNull();
  });

  it("keeps switching it off and trusting someone for the owner", () => {
    expect(antiNukeChangeRefusal(on, { ...on, antiNuke: false }, admin)).toMatch(/switch anti-nuke off/);
    expect(antiNukeChangeRefusal(on, { ...on, antiNukeWhitelist: ["friend", "me"] }, admin)).toMatch(/trusted accounts/);
    expect(antiNukeChangeRefusal(on, { antiNuke: false, antiNukeWhitelist: ["friend", "me"] }, owner)).toBeNull();
  });
});
