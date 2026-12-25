import { describe, expect, it } from "vitest";
import { healthHostFor } from "./env.js";

describe("health check host", () => {
  it("stays on the PC itself by default, so Windows Firewall never asks", () => {
    expect(healthHostFor({})).toBe("127.0.0.1");
  });
  it("listens on every interface on Render and in Docker (both set PORT)", () => {
    expect(healthHostFor({ PORT: 3080 })).toBe("0.0.0.0");
    expect(healthHostFor({ RENDER: "true" })).toBe("0.0.0.0");
  });
  it("follows BOT_HEALTH_HOST when it is set", () => {
    expect(healthHostFor({ BOT_HEALTH_HOST: " 0.0.0.0 " })).toBe("0.0.0.0");
    expect(healthHostFor({ PORT: 3080, BOT_HEALTH_HOST: "127.0.0.1" })).toBe("127.0.0.1");
  });
});
