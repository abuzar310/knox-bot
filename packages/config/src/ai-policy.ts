// A server's own settings for ZARU's AI (docs/ai-brain/wave2/design-wave2.md §6.2). The bot's /ai writes them; the rules
// for who may choose what are here, so the website can use the same ones.
import { z } from "zod";

export const AI_MODES = ["on", "answers", "staff", "off"] as const;
export type AiServerMode = (typeof AI_MODES)[number];
/** what Claude is called for: a member's question, a staff member's question, or work in the server */
export type AiUse = "memberAnswers" | "staffAnswers" | "staffActions";

const ALLOWS: Record<AiServerMode, readonly AiUse[]> = {
  on: ["memberAnswers", "staffAnswers", "staffActions"],
  answers: ["memberAnswers", "staffAnswers"],
  staff: ["staffAnswers", "staffActions"],
  off: [],
};

export const modeAllows = (mode: AiServerMode, use: AiUse): boolean => ALLOWS[mode].includes(use);
/** allows nothing that `limit` doesn't: how far an admin may go after the server owner's last choice */
export const modeFits = (mode: AiServerMode, limit: AiServerMode): boolean => ALLOWS[mode].every((use) => modeAllows(limit, use));

/** channels: what one Discord menu holds */
export const AI_POLICY_LIMITS = { channels: 25, coOwners: 5, mfaRoles: 5 } as const;

const id = z.string().regex(/^\d{17,20}$/);
const ids = (max: number) => z.array(id).max(max).refine((list) => new Set(list).size === list.length, "the same id twice");

export const aiPolicySchema = z
  .object({
    mode: z.enum(AI_MODES).default("on"),
    /** the last mode the server owner chose; null: none yet, which counts as "on" */
    ownerMode: z.enum(AI_MODES).nullable().default(null),
    /** ZARU's AI neither answers nor reads there; a category stands for all its channels */
    aiFreeChannelIds: ids(AI_POLICY_LIMITS.channels).default([]),
    /** a plain reply to ZARU gets no answer there */
    noFollowUpChannelIds: ids(AI_POLICY_LIMITS.channels).default([]),
    /** staff who count as the server owner for the AI */
    coOwnerIds: ids(AI_POLICY_LIMITS.coOwners).default([]),
    /** null: never set, so AI_MFA_TRUSTED_ROLE_IDS counts */
    mfaTrustedRoleIds: ids(AI_POLICY_LIMITS.mfaRoles).nullable().default(null),
  })
  // a key this version doesn't know may be a restriction, so it isn't skipped
  .strict();
export type AiPolicy = z.infer<typeof aiPolicySchema>;

export const DEFAULT_AI_POLICY: Readonly<AiPolicy> = Object.freeze(aiPolicySchema.parse({}));

/** what is stored: only what differs from the defaults, so an older ZARU can still read what a newer one saved */
export function trimPolicy(policy: AiPolicy): Partial<AiPolicy> {
  const same = (key: string, value: unknown): boolean => JSON.stringify(value) === JSON.stringify(DEFAULT_AI_POLICY[key as keyof AiPolicy]);
  return Object.fromEntries(Object.entries(aiPolicySchema.parse(policy)).filter(([key, value]) => !same(key, value)));
}

export type ReadPolicy = { ok: true; policy: AiPolicy } | { ok: false; /** newer: nothing is wrong but keys this version doesn't know */ why: "newer" | "unreadable"; keys: string[] };

export function readPolicy(stored: unknown): ReadPolicy {
  const read = aiPolicySchema.safeParse(stored);
  if (read.success) return { ok: true, policy: read.data };
  const { issues } = read.error;
  const keys = issues.flatMap((issue) => (issue.code === "unrecognized_keys" ? issue.keys : [issue.path.join(".")]));
  return { ok: false, why: issues.every((issue) => issue.code === "unrecognized_keys") ? "newer" : "unreadable", keys };
}
