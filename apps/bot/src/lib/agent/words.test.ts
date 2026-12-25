import { describe, expect, it } from "vitest";
import { PRIVATE_TEXT_TOOLS } from "@knox/config";
import { isOpenTurn, mayReadWords } from "./words.js";

const ASKER = "100000000000000001";
const OWNER = "100000000000000002";
const ADMIN = "100000000000000003";
const viewers = {
  asker: { userId: ASKER, serverOwner: false },
  owner: { userId: OWNER, serverOwner: true },
  admin: { userId: ADMIN, serverOwner: false },
};
const turns: Record<string, { tools: string[] | null; owner: boolean }> = {
  "no tool": { tools: [], owner: true },
  "ordinary tools": { tools: ["create_channel", "web_search"], owner: true },
  "still running, or cut off": { tools: null, owner: false },
  ...Object.fromEntries([...PRIVATE_TEXT_TOOLS].map((tool) => [`the private tool ${tool}`, { tools: ["create_channel", tool], owner: false }])),
};

describe("mayReadWords", () => {
  it.each(Object.entries(turns))("a request with %s: the asker, sometimes the server owner, never another admin", (_, { tools, owner }) => {
    const turn = { userId: ASKER, tools };
    expect(mayReadWords(viewers.asker, turn)).toBe(true);
    expect(mayReadWords(viewers.owner, turn)).toBe(owner);
    expect(mayReadWords(viewers.admin, turn)).toBe(false);
    expect(isOpenTurn(turn)).toBe(owner);
  });

  it("the server owner reads their own words whatever tools were used", () => {
    for (const { tools } of Object.values(turns)) expect(mayReadWords(viewers.owner, { userId: OWNER, tools })).toBe(true);
  });
});
