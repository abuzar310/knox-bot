import { describe, expect, it } from "vitest";
import { filterLabel } from "./music-panel.js";
import { AUDIO_FILTERS } from "./music-session.js";

describe("filterLabel", () => {
  it("names every filter /filter can set", () => {
    for (const name of Object.keys(AUDIO_FILTERS)) {
      if (name === "off") continue;
      expect(filterLabel(name)).not.toBe("Off");
    }
    expect(filterLabel("off")).toBe("Off");
  });
});
