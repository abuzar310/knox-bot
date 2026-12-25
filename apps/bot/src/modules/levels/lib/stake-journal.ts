// Open blackjack hands and higher-lower ladders hold a bet that was already taken, and they live only in memory. This
// small file lists each open bet until its game settles, so a crash, a power cut or a closed console window can't keep
// it: the next start pays every leftover bet back. No table is needed, a bet is just who, where and how much. The file
// sits in bin/ next to yt-dlp, which git ignores.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_COINS } from "../../../lib/economy-caps.js";
import { logger } from "../../../logger.js";

export type OpenStake = { guildId: string; userId: string; bet: number };

const snowflake = (v: unknown) => typeof v === "string" && /^\d{1,20}$/.test(v);

/** a bet read back from the file; anything else in it is ignored */
export function isOpenStake(v: unknown): v is OpenStake {
  const s = v as Partial<OpenStake> | null;
  return !!s && snowflake(s.guildId) && snowflake(s.userId) && Number.isInteger(s.bet) && s.bet! > 0 && s.bet! <= MAX_COINS;
}

export function createStakeJournal(file: string) {
  /** this run's open bets, plus last run's leftovers until they are paid back */
  const open = new Map<string, OpenStake>();
  /** keys of last run's leftovers, never this run's own games (paying those back would pay a bet twice) */
  const owed = new Set<string>();
  let loaded = false;

  // read once, before the first write, so a write can't drop what the last run left behind
  const load = () => {
    if (loaded) return;
    loaded = true;
    let saved: unknown;
    try {
      saved = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") logger.warn({ err, file }, "open bets list unreadable, starting a new one");
      return;
    }
    for (const [key, stake] of Object.entries(saved && typeof saved === "object" ? saved : {})) {
      if (!isOpenStake(stake)) continue;
      open.set(`prev:${key}`, { guildId: stake.guildId, userId: stake.userId, bet: stake.bet });
      owed.add(`prev:${key}`);
    }
  };

  const flush = () => {
    const body = JSON.stringify(Object.fromEntries(open));
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // written beside and renamed over, so a power cut mid-write can't leave half a list
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, body);
      try {
        fs.renameSync(tmp, file);
      } catch {
        // Windows refuses the rename while something (an antivirus scan) has the file open
        fs.writeFileSync(file, body);
      }
    } catch (err) {
      logger.warn({ err, file }, "could not save the open bets list");
    }
  };

  return {
    /** a bet was taken and its game now waits for buttons */
    hold(key: string, stake: OpenStake) {
      load();
      open.set(key, stake);
      flush();
    },
    /** the game is settling: called before its payout, so a crash after this can never pay the bet back twice */
    release(key: string) {
      load();
      if (open.delete(key)) flush();
    },
    /**
     * pays back every bet the last run left open. Call it only once this copy is the one logged in: before that, the
     * file may still be another running copy's. A payment that fails stays listed for the next try.
     */
    async refundLeftovers(pay: (stake: OpenStake) => Promise<unknown>): Promise<{ refunded: number; failed: number }> {
      load();
      const due = [...owed].map((key) => [key, open.get(key)!] as const);
      if (!due.length) return { refunded: 0, failed: 0 };
      // off the list before paying, so a crash halfway can lose a refund but never pay one twice
      for (const [key] of due) {
        open.delete(key);
        owed.delete(key);
      }
      flush();
      const results = await Promise.allSettled(due.map(([, stake]) => pay(stake)));
      let failed = 0;
      results.forEach((result, i) => {
        if (result.status === "fulfilled") return;
        failed++;
        const [key, stake] = due[i]!;
        open.set(key, stake);
        owed.add(key);
      });
      if (failed) flush();
      return { refunded: due.length - failed, failed };
    },
  };
}

const botRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

/** the bot's one list of open bets */
export const stakeJournal = createStakeJournal(path.join(botRoot, "bin", "open-stakes.json"));
