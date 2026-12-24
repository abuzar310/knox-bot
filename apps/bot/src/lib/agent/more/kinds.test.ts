// The buttons under an answer as data: when they are offered, and that their ids come back as they went out.
import { describe, expect, it } from "vitest";
import { labelled } from "../entry.js";
import { AI_BUTTON_PREFIX } from "../resolve.js";
import { snowflake } from "../testing/ids.js";
import { ticketButton } from "../ui/cards.js";
import { ActionRowBuilder, type ButtonBuilder } from "discord.js";
import type { TurnResult } from "../types.js";
import { KINDS, changeRow, forThread, goId, isMoreButton, isRerun, moreId, moreRow, offerMore, parseGo, parseMore, rootOf, type Where } from "./kinds.js";

const TURN = "abc123def456";
const [Q, FIRST, ASKER] = [snowflake(700), snowflake(699), snowflake(500)];
const message = (over: Partial<Extract<Where, { at: "message" }>> = {}): Where => ({ at: "message", id: Q, first: null, up: false, alone: false, ...over });
const PLACES: Where[] = [message(), message({ up: true }), message({ first: FIRST }), message({ alone: true }), message({ up: true, alone: true, first: FIRST }), { at: "command", askerId: ASKER }, { at: "private" }];
const rest = (id: string): string[] => id.slice(AI_BUTTON_PREFIX.length).split(":").slice(1);
const ids = (row: ActionRowBuilder<ButtonBuilder> | null): string[] => (row?.components ?? []).map((button) => (button.data as { custom_id: string }).custom_id);

describe("the ids", () => {
  it("say what was pressed, for which answer, and where the question is", () => {
    for (const where of PLACES) {
      for (const kind of KINDS) {
        const id = goId(kind, TURN, where);
        expect(parseGo(rest(id))).toEqual({ kind, turnId: TURN, where });
        expect(id.length).toBeLessThanOrEqual(100);
        expect(isMoreButton(id)).toBe(true);
      }
      expect(parseMore(rest(moreId(TURN, where)))).toEqual({ turnId: TURN, where });
    }
  });

  it("mean nothing when a part of them is missing or strange", () => {
    for (const bad of [[], ["again"], ["again", TURN], ["again", TURN, "x"], ["again", TURN, "12"], ["again", TURN, Q, "9"], ["again", TURN, Q, FIRST, FIRST], ["again", TURN, "p", FIRST], ["again", TURN, `ux${Q}`], ["again", "A B", Q], ["sudo", TURN, Q], ["again", TURN, `s${ASKER}`, FIRST]]) {
      expect(parseGo(bad), bad.join(":")).toBeNull();
    }
    expect(isMoreButton("knox:ai:undo:t:x")).toBe(false);
  });

  it("point one level up in a thread, and leave other buttons alone", () => {
    const row = moreRow({ again: true, deep: true, more: true }, TURN, message({ first: FIRST }))!;
    const ticket = new ActionRowBuilder<ButtonBuilder>().addComponents(ticketButton());
    const moved = forThread([ticket, row]);
    expect(ids(moved[0]!)).toEqual(ids(ticket));
    expect(ids(moved[1]!)).toEqual([goId("again", TURN, message({ first: FIRST, up: true })), goId("deep", TURN, message({ first: FIRST, up: true })), moreId(TURN, message({ first: FIRST, up: true }))]);
    // the row that was given stays as it was
    expect(ids(row)[0]).toBe(goId("again", TURN, message({ first: FIRST })));
    const command = moreRow({ again: true, deep: false, more: false }, TURN, { at: "command", askerId: ASKER })!;
    expect(ids(forThread([command])[0]!)).toEqual(ids(command));
  });
});

describe("offerMore", () => {
  const long = "a sentence. ".repeat(20);
  const result = (over: Partial<TurnResult> = {}) => ({ status: "answered" as const, text: long, toolsUsed: [], plan: null, executed: [], discarded: 0, ...over });
  const turn = (over: Partial<Parameters<typeof offerMore>[1]> = {}) => ({ mode: "answer" as const, entry: "mention" as const, held: false, presses: 0, deep: true, ...over });
  const ALL = { again: true, deep: true, more: true };
  const NONE = { again: false, deep: false, more: false };

  it("puts all three under a real answer to a member", () => {
    for (const entry of ["mention", "zaru_word", "prefix", "reply", "slash_ask", "ai_channel", "catch_up"] as const) expect(offerMore(result(), turn({ entry }))).toEqual(ALL);
    expect(offerMore(result({ text: "Yes.", toolsUsed: ["web_search"] }), turn())).toEqual(ALL);
    expect(offerMore(result({ status: "stopped" }), turn())).toEqual(ALL);
    expect(offerMore(result(), turn({ deep: false }))).toEqual({ ...ALL, deep: false });
    expect(offerMore(result(), turn({ presses: 2 }))).toEqual(ALL);
  });

  it("offers only another try after a failure", () => {
    expect(offerMore(result({ status: "failed", text: "That went wrong." }), turn())).toEqual({ ...NONE, again: true });
  });

  it.each([
    ["a staff turn", {}, { mode: "agent" }],
    ["/zaru", {}, { entry: "slash_zaru" }],
    ["words behind [Show me]", {}, { held: true }],
    ["the third press", {}, { presses: 3 }],
    ["short chat", { text: "lol true" }, {}],
    ["a line that names the mods", { text: "Ask one of them.", toolsUsed: ["staff_list"] }, {}],
    ["a refusal", { status: "refused" }, {}],
    ["a used-up budget", { status: "budget" }, {}],
    ["a limit", { status: "limited" }, {}],
    ["a card", { plan: {} }, {}],
    ["something done", { executed: [{}] }, {}],
    ["steps that were dropped", { discarded: 1 }, {}],
  ] as Array<[string, object, object]>)("offers nothing after %s", (_what, over, how) => {
    expect(offerMore(result(over), turn(how))).toEqual(NONE);
  });

  it("becomes no row when there is nothing in it", () => {
    expect(moreRow(NONE, TURN, message())).toBeNull();
    expect(changeRow(TURN, message()).components).toHaveLength(3);
  });
});

describe("the label of a stored question", () => {
  it("tells a press from what somebody typed", () => {
    for (const kind of KINDS) expect(isRerun(labelled("why", kind))).toBe(true);
    for (const typed of ["[deep] hi", "[again] why", "why"]) expect(isRerun(labelled(typed))).toBe(false);
  });

  it("leads back to the first turn of the question", () => {
    expect(rootOf({ id: "b", question: "[again] why", parentTurnId: "a" })).toBe("a");
    // a reply goes on from another turn, and is a question of its own
    expect(rootOf({ id: "b", question: "why", parentTurnId: "a" })).toBe("b");
    // /ask with deep on
    expect(rootOf({ id: "b", question: "[deep] why", parentTurnId: null })).toBe("b");
  });
});
