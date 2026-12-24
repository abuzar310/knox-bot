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
const crowd = (count: number) => PEOPLE.slice(1, count + 1).map((p, i) => r.tell(p, ROOMS[i % ROOMS.length]!, "zaru who won the match yesterday?"));
const started: Array<ReturnType<typeof r.start>> = [];
const start = (env: Record<string, string> = {}) => {
  started.push(r.start(env));
  return started.at(-1)!;
};

const MOD = PEOPLE[0]!;
const given = () => r.seen.filter((s) => s.method === "PUT" && /\/roles\//.test(s.route)).length;
const waitFor = async <T>(what: () => T | undefined, ms = 20_000): Promise<T> => {
  for (const from = Date.now(); Date.now() - from < ms; await sleep(50)) {
    const got = what();
    if (got) return got;
  }
  throw new Error(`it never came: ${what}`);
};
/** a mod asks for a role for everyone and gets the card */
const card = async (): Promise<any> => {
  r.tell(MOD, ROOMS[0]!, "zaru please give the newbie role to everyone here");
  return waitFor(() => [...r.messages.values()].find((m) => JSON.stringify(m.components ?? []).includes("knox:ai:ok:")));
};
const look = (m: any) => `${m.embeds?.[0]?.title}: ${String(m.embeds?.[0]?.description).replace(/\d{17,20}/g, "…").replace(/\n+/g, " / ").slice(0, 260)}`;
/** an approved mass job, cut off by this signal some seconds in, and the next start */
const cardCut = async (signal: NodeJS.Signals): Promise<void> => {
  const b = start();
  await ready(b);
  const m = await card();
  r.push(MOD, m, "knox:ai:ok:");
  await waitFor(() => given() > 5 || undefined);
  const before = given();
  say(signal, await down(b, signal));
  say("roles given before the signal, and after", [before, given() - before]);
  say("card", look(m));
  const next = start();
  await ready(next);
  await sleep(2_000);
  say("card after the next start", look(m));
  say("roles given by the next start", given() - before);
  say("plans", await r.db`select status from ai_plans`);
  say("steps", await r.db`select status, undo_state, jsonb_array_length(progress_ids) as saved from ai_actions`);
};

const RUNS: Record<string, () => Promise<void>> = {
  /** 59 members at once, twice, through the live handlers */
  async busy() {
    const b = start();
    await ready(b);
    for (let round = 0; round < 2; round++) {
      crowd(59);
      await sleep(1_000);
      for (const p of PEOPLE.slice(1, 20)) r.tell(p, ROOMS[3]!, "zaru are you there?");
      await sleep(14_000);
    }
    say("requests to Claude", r.asked.length);
    say("turns", await byStatus());
    say("messages", ends());
    say("errors", b.log.filter((l) => l.level >= 50).map((l) => l.msg));
    say("SIGTERM", await down(b));
  },
  "card-stop": () => cardCut("SIGTERM"),
  "card-crash": () => cardCut("SIGKILL"),
  /** Discord refuses a thousand requests in a row: the AI's calls pause, and nothing is approved meanwhile */
  async paused() {
    const b = start();
    await ready(b);
    const m = await card();
    r.trouble.status = 429;
    r.trouble.left = 1_100;
    r.tell(PEOPLE[5]!, ROOMS[1]!, "zaru who won the match yesterday?");
    await waitFor(() => (r.trouble.left <= 0 ? true : undefined), 60_000);
    say("pause", (await b.until(/pause for 10 minutes/, 5_000)).msg);
    const from = r.seen.length;
    r.push(MOD, m, "knox:ai:ok:");
    await sleep(3_000);
    say("roles given", given());
    say("the presser heard", r.seen.slice(from).filter((s) => /callback|webhooks/.test(s.route)).map((s) => String(s.body?.data?.content ?? s.body?.content ?? "").slice(0, 120)).filter(Boolean));
    say("plans", await r.db`select status from ai_plans`);
    r.tell(PEOPLE[6]!, ROOMS[2]!, "zaru who won the match yesterday?");
    await sleep(9_000);
    say("messages", ends());
  },
  /** 15 seconds in which Discord answers everything with 503, while 20 answers are written */
  async outage() {
    const b = start();
    await ready(b);
    crowd(20);
    await sleep(1_500);
    r.trouble.left = 1e9;
    await sleep(15_000);
    r.trouble.left = 0;
    crowd(3);
    await sleep(10_000);
    say("turns", await byStatus());
    say("messages", ends());
    say("SIGTERM", await down(b));
  },
  /** AI_AGENT=off, members and staff: a member's question and a mod's order */
  async modes() {
    for (const mode of ["off", "members", "staff"]) {
      const b = start({ AI_AGENT: mode });
      await b.until(/online$/);
      await sleep(3_000);
      const who = async (uid: string, words: string) => {
        const from = r.asked.length;
        r.tell(uid, ROOMS[4]!, words);
        await sleep(8_000);
        return r.asked.slice(from).map((a) => (a.tools > 0 ? "AI brain" : "as before"));
      };
      say(`${mode}: AI started`, b.log.some((l) => /AI is ready/.test(l.msg)));
      say(`${mode}: member`, await who(PEOPLE[7]!, "zaru who won the match yesterday?"));
      say(`${mode}: mod`, await who(MOD, "zaru please tidy up this place a bit"));
      say(`${mode}: errors`, b.log.filter((l) => l.level >= 50).map((l) => l.msg));
      say(`${mode}: SIGTERM`, await down(b));
    }
  },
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
    say("errors", b.log.filter((l) => l.level >= 50).map((l) => `${l.at} ${l.msg}`));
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
  say("last errors", started.flatMap((b) => b.log.filter((l) => l.level >= 40 && l.err)).slice(-3).map((l) => `${l.msg}: ${l.err?.stack?.slice(0, 500) ?? l.err?.message}`));
} finally {
  for (const b of started) b.child.kill("SIGKILL");
  await r.close();
}
process.exit(0);
