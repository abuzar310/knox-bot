import { describe, expect, it } from "vitest";
import { matchAutoResponse, normalizeTrigger, renderReply, type AutoResponse } from "./auto-responses.js";

const row = (trigger: string, match: AutoResponse["match"], id = 1): AutoResponse => ({
  id,
  guildId: "g",
  trigger,
  reply: "r",
  match,
  createdBy: "u",
  createdAt: new Date(),
});

describe("auto-responses", () => {
  it("matches contains, exact and starts, ignoring case and extra spaces", () => {
    const rows = [row("server ip", "contains", 1), row("hi", "exact", 2), row("!help", "starts", 3)];
    expect(matchAutoResponse("What is the   SERVER IP please?", rows)?.id).toBe(1);
    expect(matchAutoResponse("Hi", rows)?.id).toBe(2);
    expect(matchAutoResponse("hi there", rows)).toBeNull();
    expect(matchAutoResponse("!help me", rows)?.id).toBe(3);
    expect(matchAutoResponse("can you !help", rows)).toBeNull();
  });
  it("matches whole words only, in any script", () => {
    const rows = [row("hi", "contains", 1)];
    expect(matchAutoResponse("this is history", rows)).toBeNull();
    expect(matchAutoResponse("oh hi!", rows)?.id).toBe(1);
    expect(matchAutoResponse("hi", rows)?.id).toBe(1);
    expect(matchAutoResponse("chin, hi there", rows)?.id).toBe(1);
    expect(matchAutoResponse("bhai kya haal", [row("bhai", "contains", 2)])?.id).toBe(2);
    expect(matchAutoResponse("bhaiya", [row("bhai", "contains", 2)])).toBeNull();
    expect(matchAutoResponse("नमस्ते दोस्त", [row("नमस्ते", "contains", 3)])?.id).toBe(3);
    expect(matchAutoResponse("नमस्तेजी", [row("नमस्ते", "contains", 3)])).toBeNull();
    expect(matchAutoResponse("hiking trip", [row("hi", "starts", 4)])).toBeNull();
  });
  it("lets punctuation-edged triggers touch other text", () => {
    expect(matchAutoResponse("what?!ip", [row("?!", "contains", 1)])?.id).toBe(1);
    expect(matchAutoResponse("pls !help", [row("!help", "contains", 2)])?.id).toBe(2);
    expect(matchAutoResponse("x!helpme", [row("!help", "contains", 2)])).toBeNull();
  });
  it("normalises triggers and fills placeholders", () => {
    expect(normalizeTrigger("  Server   IP ")).toBe("server ip");
    expect(renderReply("Hey {user}, welcome to {server}, {username}!", null, "<@1>", "abuzar", "ZARU HQ")).toBe("Hey <@1>, welcome to ZARU HQ, abuzar!");
  });
});
