import { describe, expect, it } from "vitest";
import { anniversaryYears } from "./anniversaries.js";

const d = (iso: string) => new Date(`${iso}T12:00:00Z`);

describe("anniversaryYears", () => {
  it("counts whole years on the same day", () => {
    expect(anniversaryYears(d("2023-06-15"), d("2026-06-15"))).toBe(3);
    expect(anniversaryYears(d("2026-06-15"), d("2026-06-15"))).toBeNull();
    expect(anniversaryYears(d("2023-06-15"), d("2026-06-16"))).toBeNull();
  });

  it("celebrates 29 February joiners on the 28th in common years", () => {
    expect(anniversaryYears(d("2024-02-29"), d("2025-02-28"))).toBe(1);
    expect(anniversaryYears(d("2024-02-29"), d("2025-03-01"))).toBeNull();
    expect(anniversaryYears(d("2024-02-29"), d("2028-02-29"))).toBe(4);
    expect(anniversaryYears(d("2024-02-29"), d("2028-02-28"))).toBeNull();
  });

  it("leaves 28 February joiners on the 28th", () => {
    expect(anniversaryYears(d("2023-02-28"), d("2024-02-28"))).toBe(1);
    expect(anniversaryYears(d("2023-02-28"), d("2024-02-29"))).toBeNull();
  });
});
