// The runs of the whole bot, by hand, from apps/bot: TEST_DATABASE_URL=… npx tsx src/lib/agent/stress/whole/runs.ts <name>
// Each prints what it measured. Everything stays on this PC (rig.ts, preload.mjs).
import { PEOPLE, ROOMS, rig, sleep } from "./rig.js";

const run = process.argv[2] ?? "";
const r = await rig(run === "crash" ? 20_000 : 6_000);
const say = (what: string, value: unknown) => console.log(`${run}: ${what}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const open = async () => Number((await r.db`select count(*) as n from ai_turns where status is null`)[0]!.n);
const byStatus = async () => Object.fromEntries((await r.db`select coalesce(status, 'open') as s, count(*)::int as n from ai_turns group by 1`).map((row) => [row.s, row.n]));
const ends = () => {
  const count: Record<string, number> = {};
  for (const m of r.messages.values()) if (m.author.id === r.botId) {
    const kind = /A restart interrupted/.test(m.content) ? "says interrupted" : /part 9/.test(m.content) ? "whole" : /went wrong/.test(m.content) ? "went wrong" : /part \d/.test(m.content) ? "half, says nothing" : m.content.slice(0, 40);
    count[kind] = (count[kind] ?? 0) + 1;
  }
  return count;
};
const ready = async (b: ReturnType<typeof r.start>) => {
  await b.until(/AI is ready/);
  await b.until(/online$/);
  await sleep(1_500);
};
const down = async (b: ReturnType<typeof r.start>, signal: NodeJS.Signals = "SIGTERM") => {
  const at = Date.now();
  b.child.kill(signal);
  const end = await b.exit;
  return { ms: end.at - at, code: end.code, signal: end.signal };
};
const crowd = (count: number) => PEOPLE.slice(0, count).map((p, i) => r.tell(p, ROOMS[i % ROOMS.length]!, "zaru who won the match yesterday?"));
const started: Array<ReturnType<typeof r.start>> = [];
const start = () => {
  started.push(r.start());
  return started.at(-1)!;
};

const RUNS: Record<string, () => Promise<void>> = {
  /** Ctrl+C while 20 answers are written, then the next start */
  async stop() {
    const b = start();
    await ready(b);
    crowd(20);
    await sleep(3_000);
    say("SIGTERM", await down(b));
    say("turns", await byStatus());
    say("messages", ends());
    await ready(start());
    await sleep(4_000);
    say("open turns after the next start", await open());
    say("messages after the next start", ends());
  },
  /** the same with a database that went silent */
  async "stop-silent"() {
    const b = start();
    await ready(b);
    crowd(20);
    await sleep(3_000);
    r.state.silent = true;
    say("SIGTERM", await down(b));
    say("messages", ends());
    r.state.silent = false;
    await ready(start());
    await sleep(15_000);
    say("open turns after the next start", await open());
    say("messages after the next start", ends());
  },
  /** the power goes while 50 answers are written */
  async crash() {
    const b = start();
    await ready(b);
    crowd(50);
    await sleep(9_000);
    say("open turns", await open());
    say("SIGKILL", await down(b, "SIGKILL"));
    const again = start();
    await again.until(/online$/);
    const from = Date.now();
    r.tell(PEOPLE[55]!, ROOMS[9]!, "zaru are you back again?");
    const left = () => ends()["half, says nothing"] ?? 0;
    for (let was = -1; Date.now() - from < 60_000; await sleep(250)) {
      const now = left();
      if (now !== was) was = now;
      if (!now && !(await open())) break;
    }
    say("all closed after", `${Date.now() - from} ms`);
    say("the next start", again.log.filter((l) => /online|AI|interrupted|recover|lock|holding/i.test(l.msg)).map((l) => `${l.at} ${l.msg}`));
    say("when each was closed (ms after online)", r.seen.filter((s) => s.method === "PATCH" && /interrupted/.test(s.body?.content ?? "")).map((s) => s.at - from));
    say("messages", ends());
    say("turns", await byStatus());
  },
  /** the PC starts ZARU before the network is there: 25 seconds of a silent database */
  async cold() {
    r.state.silent = true;
    const b = start();
    await sleep(25_000);
    r.state.silent = false;
    const from = Date.now();
    await b.until(/online$/, 120_000);
    say("online after the line came back", `${Date.now() - from} ms`);
    r.tell(PEOPLE[0]!, ROOMS[0]!, "zaru who won the match yesterday?");
    const ai = await b.until(/AI is ready/, 120_000).catch((err: Error) => ({ at: err.message }));
    say("AI ready after start", ai.at);
    await sleep(9_000);
    r.tell(PEOPLE[1]!, ROOMS[1]!, "zaru who won the match yesterday?");
    await sleep(9_000);
    say("messages", ends());
    say("warnings", b.log.filter((l) => l.level >= 50).map((l) => `${l.at} ${l.msg}`));
  },
  /** Ctrl+C while it still waits for a silent database */
  async "stop-early"() {
    r.state.silent = true;
    const b = start();
    await sleep(12_000);
    say("SIGTERM", await down(b));
  },
  /** the database goes silent while the bot runs, and comes back */
  async silent() {
    const b = start();
    await ready(b);
    r.state.silent = true;
    const from = Date.now();
    crowd(3);
    for (; Date.now() - from < 45_000 && Object.values(ends()).reduce((a, c) => a + c, 0) < 3; await sleep(100));
    say("first words after", `${Date.now() - from} ms`);
    say("messages", ends());
    await sleep(Math.max(0, 25_000 - (Date.now() - from)));
    r.state.silent = false;
    for (let i = 0; i < 5; i++) {
      const before = ends()["whole"] ?? 0;
      r.tell(PEOPLE[10 + i]!, ROOMS[5]!, "zaru who won the match yesterday?");
      await sleep(9_000);
      say(`question ${i + 1} after the line came back`, (ends()["whole"] ?? 0) > before ? "answered" : "not answered");
    }
    say("messages", ends());
  },
};
try {
  await RUNS[run]!();
} catch (err) {
  say("broke off", String(err).slice(0, 900));
} finally {
  for (const b of started) b.child.kill("SIGKILL");
  await r.close();
}
process.exit(0);
