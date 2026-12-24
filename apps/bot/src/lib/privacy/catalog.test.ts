// Every table that names a person has an entry in the catalogue, so whoever adds a table decides what /privacy does with it.
import * as db from "@knox/db";
import { getTableColumns, getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { KEEP } from "../agent/retention.js";
import { BOXES, CATALOG, KEPT_LINES, STAYS } from "./catalog.js";
import { parsePrivacyId, privacyId } from "./ids.js";

/** a column that holds a Discord account's id, or a list of them */
const PERSON = /_by$|^(?:user|member|target|moderator|owner|author|opener|host|actor|requester|approver|subject|inviter|reviewer|allow)_id$|^(?:entries|owner_told)$/;

const tables = Object.values(db as Record<string, unknown>).filter((one): one is PgTable => is(one, PgTable));
const people = new Map(tables.map((table) => [getTableName(table), Object.values(getTableColumns(table)).map((column) => column.name).filter((name) => PERSON.test(name))]));

describe("the catalogue", () => {
  it("has every table with a person's id, with all of its columns, and no other", () => {
    expect(tables.length).toBeGreaterThan(40);
    const named = Object.fromEntries([...people].filter(([, columns]) => columns.length).map(([name, columns]) => [name, [...columns].sort()]));
    expect(Object.fromEntries(Object.entries(CATALOG).map(([name, entry]) => [name, [...entry.people].sort()]))).toEqual(named);
  });

  it("says of each table which box deletes it or why it stays, and uses every box and reason", () => {
    for (const [name, { box, stays }] of Object.entries(CATALOG)) expect(box ?? stays, name).toBeTruthy();
    const all = Object.values(CATALOG);
    expect(BOXES.map((box) => box.id).filter((id) => !all.some((entry) => entry.box === id))).toEqual([]);
    expect(Object.keys(STAYS).filter((id) => !all.some((entry) => entry.stays === id))).toEqual([]);
  });

  it("names the times the clean-up keeps, and fits Discord's form", () => {
    expect(KEPT_LINES.join("\n")).toContain(`shortened: ${KEEP.turns} days`);
    expect(KEPT_LINES.join("\n")).toContain(`for staff: ${KEEP.actions} days`);
    for (const { label, hint } of BOXES) expect(Math.max(label.length, hint.length)).toBeLessThanOrEqual(100);
    expect(BOXES.length).toBeLessThanOrEqual(10);
  });
});

describe("the ids", () => {
  const G = "123456789012345678";
  it("carry the server and the wanted state, and nothing else is one", () => {
    expect(parsePrivacyId(privacyId("notes", G))).toEqual({ action: "notes", guildId: G, on: false });
    expect(parsePrivacyId(privacyId("memory", G, true))).toEqual({ action: "memory", guildId: G, on: true });
    for (const id of ["knox:privacy:", `knox:privacy:drop:${G}`, "knox:privacy:notes:12", `knox:privacy:memory:${G}`, `knox:privacy:notes:${G}:on`, `${privacyId("notes", G)}:x`]) expect(parsePrivacyId(id), id).toBeNull();
  });
});
