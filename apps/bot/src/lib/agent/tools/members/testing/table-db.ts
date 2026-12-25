// A small in-memory database for tests: it runs the drizzle queries the moderation libs make (select, insert with
// defaults, unique keys and on-conflict, update, delete) against plain rows, so case numbers, lock records, temp
// roles and quarantines behave as they do in Postgres. Tests only.
import { Column, SQL, getTableColumns, is } from "drizzle-orm";
import { PgDialect, getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import type { KnoxClient } from "../../../../../client.js";

type Row = Record<string, any>;
type Test = (row: Row) => boolean;

const dialect = new PgDialect();
const comparable = (value: unknown): unknown => (value instanceof Date ? value.getTime() : typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? Date.parse(value) : value);

/** the WHERE of a query as a function of a row; throws on SQL it doesn't know, so a test never passes by accident */
function compile(table: PgTable, where: SQL | undefined): Test {
  if (!where) return () => true;
  const { sql, params } = dialect.sqlToQuery(where);
  const tokens = sql.match(/"[^"]+"(?:\."[^"]+")?|\$\d+|'[^']*'|->>|<=|>=|<>|[=<>(),]|\w+/g) ?? [];
  const keyOf = new Map(Object.entries(getTableColumns(table)).map(([key, column]) => [(column as Column).name, key]));
  let i = 0;
  const peek = () => tokens[i];
  const take = (wanted?: string): string => {
    const token = tokens[i++];
    if (token === undefined || (wanted !== undefined && token !== wanted)) throw new Error(`the test database can't read: ${sql}`);
    return token;
  };
  type Value = (row: Row) => unknown;
  const value = (): Value => {
    const token = take();
    if (token.startsWith("$")) {
      const param = comparable(params[Number(token.slice(1)) - 1]);
      return () => param;
    }
    if (token.startsWith("'")) return () => token.slice(1, -1);
    const name = /"([^"]+)"$/.exec(token)?.[1];
    const key = name === undefined ? undefined : keyOf.get(name);
    if (key === undefined) throw new Error(`the test database can't read ${token} in: ${sql}`);
    if (peek() === "->>") {
      take();
      const path = take().slice(1, -1);
      return (row) => row[key]?.[path] ?? null;
    }
    return (row) => comparable(row[key]);
  };
  const compare = (): Test => {
    const left = value();
    const op = take();
    if (op === "is") {
      const not = peek() === "not" ? Boolean(take()) : false;
      take("null");
      return (row) => (left(row) == null) !== not;
    }
    if (op === "in") {
      take("(");
      const list: Value[] = [value()];
      while (peek() === ",") {
        take();
        list.push(value());
      }
      take(")");
      return (row) => list.some((entry) => entry(row) === left(row));
    }
    const right = value();
    const known = (row: Row) => left(row) != null && right(row) != null;
    const ops: Record<string, Test> = {
      "=": (row) => known(row) && left(row) === right(row),
      "<>": (row) => known(row) && left(row) !== right(row),
      "<": (row) => known(row) && (left(row) as number) < (right(row) as number),
      "<=": (row) => known(row) && (left(row) as number) <= (right(row) as number),
      ">": (row) => known(row) && (left(row) as number) > (right(row) as number),
      ">=": (row) => known(row) && (left(row) as number) >= (right(row) as number),
    };
    const test = ops[op];
    if (!test) throw new Error(`the test database can't read ${op} in: ${sql}`);
    return test;
  };
  const term = (): Test => {
    if (peek() !== "(") return compare();
    take("(");
    const inner = either();
    take(")");
    return inner;
  };
  const both = (): Test => {
    const parts = [term()];
    while (peek() === "and") {
      take();
      parts.push(term());
    }
    return (row) => parts.every((part) => part(row));
  };
  const either = (): Test => {
    const parts = [both()];
    while (peek() === "or") {
      take();
      parts.push(both());
    }
    return (row) => parts.some((part) => part(row));
  };
  const test = either();
  if (i !== tokens.length) throw new Error(`the test database can't read: ${sql}`);
  return test;
}

export type TableDb = {
  db: KnoxClient["db"];
  /** the rows of a table, live */
  rows(table: PgTable): Row[];
  /** adds a row with the table's defaults */
  add(table: PgTable, values: Row): Row;
  /** every write from now on to this table is refused (null: none) */
  refuse(table: PgTable | null): void;
};

export function tableDb(): TableDb {
  const tables = new Map<PgTable, Row[]>();
  let serial = 0;
  let refused: PgTable | null = null;
  const rows = (table: PgTable): Row[] => {
    if (!tables.has(table)) tables.set(table, []);
    return tables.get(table)!;
  };
  const refuse = (table: PgTable) => {
    if (refused === table) throw new Error("the database refused the write");
  };

  /** the column sets that must be unique: indexes, constraints and the primary key */
  const uniqueKeys = (table: PgTable): string[][] => {
    const config = getTableConfig(table);
    const names = new Map(Object.entries(getTableColumns(table)).map(([key, column]) => [(column as Column).name, key]));
    const keys = (columns: ReadonlyArray<{ name?: string }>) => columns.map((column) => names.get(column.name ?? "") ?? "");
    return [
      ...config.indexes.filter((index) => index.config.unique).map((index) => keys(index.config.columns as Array<{ name?: string }>)),
      ...config.uniqueConstraints.map((constraint) => keys(constraint.columns)),
      ...config.primaryKeys.map((key) => keys(key.columns)),
      ...config.columns.filter((column) => column.primary || column.isUnique).map((column) => keys([column])),
    ];
  };
  const complete = (table: PgTable, values: Row): Row => {
    const row: Row = {};
    for (const [key, raw] of Object.entries(getTableColumns(table))) {
      const column = raw as Column;
      if (values[key] !== undefined) row[key] = values[key];
      else if (column.columnType === "PgSerial" || column.columnType === "PgBigSerial53") row[key] = ++serial;
      else if (column.defaultFn) row[key] = column.defaultFn();
      else if (column.default !== undefined) row[key] = is(column.default, SQL) ? new Date() : structuredClone(column.default);
      else row[key] = null;
    }
    return row;
  };
  const project = (table: PgTable, found: Row[], fields: Record<string, unknown> | undefined): Row[] => {
    if (!fields) return found.map((row) => ({ ...row }));
    const names = new Map<unknown, string>(Object.entries(getTableColumns(table)).map(([key, column]) => [column, key]));
    const summary = Object.values(fields).some((field) => is(field, SQL));
    const pick = (row: Row): Row => Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, row[names.get(field)!]]));
    if (!summary) return found.map(pick);
    return [
      Object.fromEntries(
        Object.entries(fields).map(([name, field]) => {
          const text = dialect.sqlToQuery(field as SQL).sql;
          if (/^count\(/i.test(text)) return [name, found.length];
          const column = /^coalesce\(max\("[^"]+"\."([^"]+)"\), 0\)$/i.exec(text)?.[1];
          const key = Object.entries(getTableColumns(table)).find(([, c]) => (c as Column).name === column)?.[0];
          if (!key) throw new Error(`the test database can't work out: ${text}`);
          return [name, Math.max(0, ...found.map((row) => Number(row[key])))];
        }),
      ),
    ];
  };

  /** a query builder: every method stores its argument, awaiting it runs the query */
  const query = (run: (parts: Record<string, any>) => unknown): any => {
    const parts: Record<string, any> = {};
    const builder: any = new Proxy(
      {},
      {
        get(_target, name) {
          if (name === "then") {
            // a turn of the event loop, so two writers can overlap as they do over a real connection
            return (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => new Promise((resolve) => setImmediate(resolve)).then(() => run(parts)).then(ok, bad);
          }
          return (...args: unknown[]) => {
            parts[String(name)] = args.length ? args : [true];
            return builder;
          };
        },
      },
    );
    return builder;
  };

  const db: any = {
    select: (fields?: Record<string, unknown>) =>
      query((q) => {
        const table = q.from[0] as PgTable;
        let found = rows(table).filter(compile(table, q.where?.[0]));
        for (const by of [...(q.orderBy ?? [])].reverse()) {
          const [, name, down] = /"([^"]+)"(?: (desc))?(?: asc)?$/.exec(is(by, Column) ? `"${by.name}"` : dialect.sqlToQuery(by as SQL).sql)!;
          const key = Object.entries(getTableColumns(table)).find(([, c]) => (c as Column).name === name)![0];
          found = [...found].sort((a, b) => {
            const [x, y] = [comparable(a[key]) as number, comparable(b[key]) as number];
            return (x < y ? -1 : x > y ? 1 : 0) * (down ? -1 : 1);
          });
        }
        return project(table, q.limit ? found.slice(0, q.limit[0]) : found, fields);
      }),
    insert: (table: PgTable) =>
      query((q) => {
        refuse(table);
        const written: Row[] = [];
        for (const values of [q.values[0]].flat()) {
          const row = complete(table, values);
          const twin = rows(table).find((other) => uniqueKeys(table).some((keys) => keys.every((key) => row[key] !== null && comparable(row[key]) === comparable(other[key]))));
          if (!twin) rows(table).push(row);
          else if (q.onConflictDoUpdate) Object.assign(twin, q.onConflictDoUpdate[0].set);
          else if (!q.onConflictDoNothing) throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
          written.push(twin ?? row);
        }
        return q.returning ? written.map((row) => ({ ...row })) : [];
      }),
    update: (table: PgTable) =>
      query((q) => {
        refuse(table);
        const found = rows(table).filter(compile(table, q.where?.[0]));
        for (const row of found) for (const [key, value] of Object.entries(q.set[0])) if (value !== undefined) row[key] = value;
        return q.returning ? found.map((row) => ({ ...row })) : [];
      }),
    delete: (table: PgTable) =>
      query((q) => {
        refuse(table);
        const gone = new Set(rows(table).filter(compile(table, q.where?.[0])));
        tables.set(table, rows(table).filter((row) => !gone.has(row)));
        return q.returning ? [...gone] : [];
      }),
    execute: () => Promise.resolve({ rows: [] }),
    transaction: (fn: (tx: unknown) => unknown) => Promise.resolve(fn(db)),
  };

  return {
    db,
    rows,
    add(table, values) {
      const row = complete(table, values);
      rows(table).push(row);
      return row;
    },
    refuse(table) {
      refused = table;
    },
  };
}
