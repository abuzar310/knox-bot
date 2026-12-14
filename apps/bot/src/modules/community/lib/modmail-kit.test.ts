import { describe, expect, it } from "vitest";
import {
  REMIND_GAP_MS,
  RENAME_GAP_MS,
  STALE_MS,
  mailAfter,
  mailName,
  makeKeyedQueue,
  makeRenamer,
  onePerGuild,
  staleLine,
  staleMail,
  staleMailByGuild,
  threadLost,
} from "./modmail-kit.js";

const now = 1_800_000_000_000;

describe("mailAfter", () => {
  it("opens when the member writes and waits once a staff answer reached them", () => {
    expect(mailAfter("waiting", "member")).toBe("open");
    expect(mailAfter("open", "staff")).toBe("waiting");
  });

  it("stays as it was when the answer could not be delivered", () => {
    expect(mailAfter("open", "staff", false)).toBe("open");
  });

  it("never reopens a closed conversation", () => {
    expect(mailAfter("closed", "member")).toBe("closed");
    expect(mailAfter("closed", "staff")).toBe("closed");
  });
});

describe("mailName", () => {
  it("puts the status in front and replaces an earlier mark", () => {
    expect(mailName("abuzar · 123", "open")).toBe("🟢 abuzar · 123");
    expect(mailName("🟢 abuzar · 123", "waiting")).toBe("🟡 abuzar · 123");
    expect(mailName("🟡 abuzar · 123", "closed")).toBe("🔒 abuzar · 123");
  });

  it("keeps within Discord's hundred characters", () => {
    expect(mailName("x".repeat(120), "open").length).toBe(100);
  });
});

describe("staleMail", () => {
  const row = (id: number, status: string, hoursAgo: number, remindedHoursAgo: number | null = null) => ({
    id,
    status,
    statusAt: new Date(now - hoursAgo * 3_600_000),
    remindedAt: remindedHoursAgo === null ? null : new Date(now - remindedHoursAgo * 3_600_000),
  });

  it("lists members waiting more than twelve hours, oldest first", () => {
    const rows = [row(1, "open", 13), row(2, "open", 11), row(3, "waiting", 40), row(4, "open", 30)];
    expect(staleMail(rows, now).map((r) => r.id)).toEqual([4, 1]);
  });

  it("brings a conversation up once a day, not every time it looks", () => {
    expect(staleMail([row(1, "open", 20, 2)], now)).toEqual([]);
    expect(staleMail([row(1, "open", 40, 25)], now).map((r) => r.id)).toEqual([1]);
    expect(STALE_MS).toBeLessThan(REMIND_GAP_MS);
  });

  it("lists a screenful at most", () => {
    const many = Array.from({ length: 30 }, (_, i) => row(i, "open", 13 + i));
    expect(staleMail(many, now)).toHaveLength(20);
  });
});

describe("staleLine", () => {
  it("links each thread with how long it has waited", () => {
    const text = staleLine([{ threadId: "77", statusAt: new Date(now) }]);
    expect(text).toContain("<#77>");
    expect(text).toContain(`<t:${now / 1000}:R>`);
  });
});

describe("makeRenamer", () => {
  it("renames at once the first time, then once per gap with the last name asked for", async () => {
    let at = now;
    const sent: string[] = [];
    const timers: { run: () => void; ms: number }[] = [];
    const renamer = makeRenamer(async (id, name) => void sent.push(`${id}:${name}`), { gapMs: 300_000, now: () => at, later: (run, ms) => timers.push({ run, ms }) });

    expect(renamer.want("t", "🟢 a")).toBe(true);
    at += 60_000;
    expect(renamer.want("t", "🟡 a")).toBe(false);
    expect(renamer.want("t", "🟢 a again")).toBe(false);
    expect(sent).toEqual(["t:🟢 a"]);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(240_000);

    at += 240_000;
    timers[0]!.run();
    expect(sent).toEqual(["t:🟢 a", "t:🟢 a again"]);

    at += 300_000;
    expect(renamer.want("t", "🟡 a later")).toBe(true);
    expect(renamer.want("other", "🟢 b")).toBe(true);
  });

  it("spends one of Discord's two renames per ten minutes, leaving the other for closing", () => {
    expect(RENAME_GAP_MS).toBe(10 * 60_000);
  });

  it("drops a pending name when the thread is forgotten", () => {
    let at = now;
    const sent: string[] = [];
    const timers: (() => void)[] = [];
    const renamer = makeRenamer(async (id, name) => void sent.push(`${id}:${name}`), { now: () => at, later: (run) => timers.push(run) });
    renamer.want("t", "one");
    at += 1000;
    renamer.want("t", "two");
    renamer.forget("t");
    timers[0]!();
    expect(sent).toEqual(["t:one"]);
  });
});

describe("staleMailByGuild", () => {
  const row = (id: number, guildId: string, hoursAgo: number) => ({
    id,
    guildId,
    status: "open",
    statusAt: new Date(now - hoursAgo * 3_600_000),
    remindedAt: null,
  });

  it("gives every server its own screenful, so old mail elsewhere can't crowd a server out", () => {
    // thirty very old conversations in a server ZARU can't remind, and one in a server it can
    const stuck = Array.from({ length: 30 }, (_, i) => row(i, "gone", 100 + i));
    const result = staleMailByGuild([...stuck, row(99, "live", 13)], now);
    expect(result.get("live")?.map((r) => r.id)).toEqual([99]);
    expect(result.get("gone")).toHaveLength(20);
  });

  it("leaves out servers with nothing stale", () => {
    expect(staleMailByGuild([row(1, "a", 2)], now).size).toBe(0);
  });
});

describe("onePerGuild", () => {
  it("keeps the newest conversation of each server", () => {
    const rows = [
      { id: 3, guildId: "a" },
      { id: 7, guildId: "a" },
      { id: 5, guildId: "b" },
    ];
    expect(onePerGuild(rows).map((r) => r.id).sort()).toEqual([5, 7]);
  });
});

describe("makeKeyedQueue", () => {
  it("runs the same key one at a time, in order, and other keys alongside", async () => {
    const queue = makeKeyedQueue();
    const log: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = queue.run("u1", async () => {
      log.push("u1 first start");
      await gate;
      log.push("u1 first end");
      return 1;
    });
    const second = queue.run("u1", async () => {
      log.push("u1 second");
      return 2;
    });
    const other = queue.run("u2", async () => {
      log.push("u2");
      return 3;
    });
    await other;
    expect(log).toEqual(["u1 first start", "u2"]);
    release();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(log).toEqual(["u1 first start", "u2", "u1 first end", "u1 second"]);
  });

  it("keeps going after a task fails, and forgets keys with nothing left to do", async () => {
    const queue = makeKeyedQueue();
    const failed = queue.run("k", async () => {
      throw new Error("boom");
    });
    const next = queue.run("k", async () => "ok");
    await expect(failed).rejects.toThrow("boom");
    expect(await next).toBe("ok");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(queue.size).toBe(0);
  });
});

describe("threadLost", () => {
  it("is true for a deleted thread and for a thread ZARU may no longer see or write in", () => {
    expect(threadLost({ code: 10003, status: 404 })).toBe(true);
    expect(threadLost({ status: 404 })).toBe(true);
    expect(threadLost({ code: 50001, status: 403 })).toBe(true);
    expect(threadLost({ code: 50013, status: 403 })).toBe(true);
  });

  it("is false for Discord being slow or down, so the conversation stays open", () => {
    expect(threadLost({ status: 500 })).toBe(false);
    expect(threadLost({ status: 429 })).toBe(false);
    expect(threadLost(new Error("Request aborted"))).toBe(false);
    expect(threadLost(null)).toBe(false);
    expect(threadLost(undefined)).toBe(false);
  });
});
