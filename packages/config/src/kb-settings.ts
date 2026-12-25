// A server's help desk: its help channels, who gets pinged, where staff hear of it. The bot's /kb writes it; the limits
// are here so the website can use the same ones.
import { z } from "zod";

export const KB_LIMITS = { question: 200, answer: 1_800, entries: 500, helpChannels: 5 } as const;

const id = z.string().regex(/^\d{17,20}$/);

const helpChannel = z.object({
  id,
  /** watch: nothing is posted, only what would have been */
  mode: z.enum(["answer", "watch"]),
  /** when this mode was set */
  since: z.string().datetime(),
  /** when staff were asked whether ZARU should start answering; null: not yet */
  askedAt: z.string().datetime().nullable().default(null),
});
export type KbHelpChannel = z.infer<typeof helpChannel>;

export const kbSettingsSchema = z.object({
  helpChannels: z.array(helpChannel).max(KB_LIMITS.helpChannels).default([]),
  starterTopics: z.boolean().default(true),
  helperRoleId: id.nullable().default(null),
  staffChannelId: id.nullable().default(null),
});
export type KbSettings = z.infer<typeof kbSettingsSchema>;

export type KbTopic = { name: string; /** what the staff form suggests */ route: "staff" | "admins"; phrases: readonly string[] };

/** the ready-made list of what always goes to a person: one switch, on once the server has a help channel */
export const STARTER_TOPICS: readonly KbTopic[] = [
  { name: "Appeals", route: "staff", phrases: ["unban me", "unmute me", "appeal my ban", "appeal my mute", "mujhe unban", "mera ban hatao", "ban hata do"] },
  { name: "Reports", route: "staff", phrases: ["report a member", "someone is harassing me", "someone is threatening me", "koi gaali de raha hai"] },
  { name: "Payments", route: "admins", phrases: ["refund", "i paid but", "payment problem", "paise wapas"] },
  { name: "Hacked accounts", route: "staff", phrases: ["my account got hacked", "i got hacked", "account hack ho gaya"] },
];
