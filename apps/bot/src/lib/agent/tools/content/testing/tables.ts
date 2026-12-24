// The database tables ZARU's features live in, held in memory for the content tools' tests: inserts, updates and
// deletes really change the rows, and conditions made of eq / gt / and are really checked. Anything else in a
// condition (raw SQL) counts as true.
import { Column, Param, SQL, StringChunk, getTableColumns, type Table } from "drizzle-orm";
import type { World } from "../../../testing/fakes.js";

type Row = Record<string, any>;
type Check = (row: Row) => boolean;

/** the "column = value" and "column > value" parts of a condition */
function checksOf(table: Table, condition: unknown): Check[] {
  if (!(condition instanceof SQL)) return [];
  const keyOf = new Map(Object.entries(getTableColumns(table)).map(([key, column]) => [column as Column, key]));
  const checks: Check[] = [];
  const chunks = condition.queryChunks;
  chunks.forEach((chunk, i) => {
    if (chunk instanceof SQL) checks.push(...checksOf(table, chunk));
    const [operator, value] = [chunks[i + 1], chunks[i + 2]];
    if (!(chunk instanceof Column) || !(operator instanceof StringChunk) || !(value instanceof Param)) return;
    const key = keyOf.get(chunk);
    const op = operator.value.join("").trim();
    if (!key) return;
    if (op === "=") checks.push((row) => row[key] === value.value);
    if (op === ">") checks.push((row) => row[key] > (value.value as number));
  });
  return checks;
}

export type Tables = {
  rows(table: Table): Row[];
  add(table: Table, row: Row): Row;
};

/** makes the world's database remember; its writes are still listed in w.db.writes */
export function memoryTables(w: World): Tables {
  const data = new Map<Table, Row[]>();
  const rows = (table: Table) => data.get(table) ?? data.set(table, []).get(table)!;
  let lastId = 0;
  const add = (table: Table, values: Row): Row => {
    const row: Row = {};
    for (const [key, column] of Object.entries(getTableColumns(table))) {
      const fallback = (column as Column).default;
      row[key] = values[key] ?? (key === "id" ? ++lastId : fallback instanceof SQL ? new Date() : (structuredClone(fallback) ?? null));
    }
    rows(table).push(row);
    return row;
  };
  /** every call on a query returns the query; awaiting it runs it once */
  const query = (run: (calls: Map<string, unknown[]>) => Row[]) => {
    const calls = new Map<string, unknown[]>();
    let result: Row[] | null = null;
    const chain: any = new Proxy(() => undefined, {
      get(_t, name) {
        if (name === "then") return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve().then(() => (result ??= run(calls))).then(ok, bad);
        if (name === "catch") return () => chain;
        return (...args: unknown[]) => {
          calls.set(String(name), args);
          return chain;
        };
      },
    });
    return chain;
  };
  const matching = (table: Table, calls: Map<string, unknown[]>) => {
    const checks = checksOf(table, calls.get("where")?.[0]);
    return rows(table).filter((row) => checks.every((check) => check(row)));
  };
  const note = (op: "insert" | "update" | "delete", table: Table, values?: unknown) => void w.db.writes.push({ op, table, values: values as Row });
  const db = w.client.db as any;
  db.select = () =>
    query((calls) => {
      const table = calls.get("from")![0] as Table;
      return matching(table, calls).map((row) => ({ ...row }));
    });
  db.insert = (table: Table) =>
    query((calls) => {
      const values = calls.get("values")![0] as Row;
      note("insert", table, values);
      const conflict = (calls.get("onConflictDoUpdate") ?? calls.get("onConflictDoNothing"))?.[0] as { target?: Column | Column[]; set?: Row } | undefined;
      const columns = Object.entries(getTableColumns(table));
      const keys = [conflict?.target ?? []].flat().map((column) => columns.find(([, c]) => c === column)![0]);
      const old = keys.length ? rows(table).find((row) => keys.every((key) => row[key] === values[key])) : undefined;
      if (!old) return [{ ...add(table, values) }];
      if (!conflict?.set) return [];
      return [{ ...Object.assign(old, conflict.set) }];
    });
  db.update = (table: Table) =>
    query((calls) => {
      const set = calls.get("set")![0] as Row;
      note("update", table, set);
      return matching(table, calls).map((row) => ({ ...Object.assign(row, set) }));
    });
  db.delete = (table: Table) =>
    query((calls) => {
      note("delete", table);
      const gone = matching(table, calls);
      data.set(table, rows(table).filter((row) => !gone.includes(row)));
      return gone;
    });
  return { rows, add };
}
