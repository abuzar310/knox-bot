// What a part of ZARU's AI may plug into the core (design-wave2.md §3.1). One file per area; areas/index.ts asks
// them all. An area file imports only types and small constants; everything heavy is loaded with await import() inside
// its functions, tools excepted. An area that fails is skipped, so a rule that forbids something never lives only here.
import type { ActionRowBuilder, AnySelectMenuInteraction, ButtonBuilder, ButtonInteraction, Guild, GuildMember, GuildTextBasedChannel, Message, ModalSubmitInteraction } from "discord.js";
import type { GuildSettings } from "@knox/config";
import type { KnoxDb } from "@knox/db";
import type { KnoxClient } from "../../../client.js";
import type { PermissionRoleRow } from "../../../types.js";
import type { Rerun, TurnSource } from "../context/content.js";
import type { ReachRules } from "../reach.js";
import type { AgentMode, AnyAgentTool, Asker, TurnEntry, TurnResult } from "../types.js";
import type { FinishExtras } from "../ui/streamer.js";

export type { TurnProfile } from "../entry.js";
export type { FinishExtras, ReachRules, Rerun };

export type AreaPress = ButtonInteraction<"cached"> | AnySelectMenuInteraction<"cached"> | ModalSubmitInteraction<"cached">;
/** packages/db exports no type for this */
export type KnoxTx = Parameters<Parameters<KnoxDb["transaction"]>[0]>[0];

export type TurnStart = {
  client: KnoxClient;
  guild: Guild;
  channel: GuildTextBasedChannel;
  member: GuildMember;
  asker: Asker;
  mode: AgentMode;
  entry: TurnEntry;
  source: TurnSource;
  text: string;
  settings: GuildSettings;
  rows: PermissionRoleRow[];
  /** only the asker will read the answer */
  private: boolean;
};

export type TurnEnd = TurnStart & {
  turnId: string;
  parentTurnId: string | null;
  /** the asker's message; null after a slash command */
  question: Message | null;
  burst: Message[];
  rerun: Rerun | null;
  /** it ran on the stronger model */
  deep: boolean;
  isPrivate: boolean;
  /** people without a staff rank can read it */
  publicReply: boolean;
  /** others can read along, and the words in `result` are not for them: they wait behind [Show me], or went to the asker alone. False for a private answer: that is isPrivate */
  held: boolean;
  result: TurnResult;
};

export type AgentArea = {
  name: "cards" | "answers" | "web" | "knowledge" | "hands" | "control" | "recovery";
  /** added to AGENT_TOOLS */
  tools?: readonly AnyAgentTool[];
  /** first word after "knox:ai:" → handler; `rest` is what follows it. always: also with the Admin module off */
  presses?: Readonly<Record<string, { run(press: AreaPress, rest: string[], client: KnoxClient): Promise<void>; always?: boolean }>>;
  /** fills reach.ts (§3.5). Asked once at the start, on its own, so it also stands when the rest of the AI doesn't start */
  reach?(client: KnoxClient): Promise<ReachRules>;
  /** may answer a turn with one line of code before it costs anything; null: go on. Never a place for a rule that forbids something */
  before?(turn: TurnStart): Promise<{ say: string; rows?: ActionRowBuilder<ButtonBuilder>[] } | null>;
  /** trusted lines for <zaru_context>: ids and fixed words only, never text a member wrote */
  header?(turn: TurnStart): Promise<string[]>;
  /** rows and one small line under a finished answer */
  under?(turn: TurnEnd): Promise<FinishExtras | null>;
  /** the answer stands and the ids of its messages are known */
  after?(turn: TurnEnd, messageIds: readonly string[]): Promise<void>;
  /** before the login, once the store is there */
  init?(client: KnoxClient): Promise<void>;
  /** the bot is ready and cut-off turns are closed */
  start?(client: KnoxClient): Promise<void>;
  /** clean shutdown, first of all: take nothing new */
  stop?(): Promise<void>;
  /** clean shutdown, after the running turns ended and before the instance lock is released: write what is still in memory */
  flush?(): Promise<void>;
  jobs?: ReadonlyArray<{ name: string; every: "tick" | "hour" | "day"; wait: boolean; run(client: KnoxClient): Promise<void> }>;
  /** for /privacy: what this area keeps about one person. Built from the handle alone, because the AI may be off */
  personal?: {
    lines(db: KnoxDb, guildId: string, userId: string): Promise<string[]>;
    /** in the caller's transaction; how many rows per table */
    forget(tx: KnoxDb | KnoxTx, guildId: string, userId: string): Promise<Record<string, number>>;
  };
};
